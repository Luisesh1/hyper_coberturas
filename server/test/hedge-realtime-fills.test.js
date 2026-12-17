/**
 * Ejecuciones de coberturas en tiempo real: un Hyperliquid falso (WebSocket con
 * los mensajes documentados + órdenes y posición en memoria) contra el cliente WS,
 * el enrutado y HedgeService reales. No sale ninguna conexión de esta máquina.
 */
process.env.WS_RECONNECT_DELAY_MS = '50';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const config = require('../src/config');
const hedgeRegistry = require('../src/services/hedge.registry');
const botRegistry = require('../src/services/bot.registry');
const hlRegistry = require('../src/services/hyperliquid.registry');
const accountsService = require('../src/services/hyperliquid-accounts.service');
const botFills = require('../src/services/lab/bot-fills.service');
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
      // Como el cliente real: si la orden ya no existe, el error va en la respuesta y no se lanza.
      cancelOrder: async (_asset, oid) => ({
        status: 'ok', response: { data: { statuses: [this.orders.delete(Number(oid)) ? 'success' : { error: 'Order was never placed, already canceled, or filled.' }] } },
      }),
      placeTriggerEntry: async (order) => this._place('entry', order),
      placeSL: async (order) => {
        if (this.slRejections > 0) { this.slRejections -= 1; throw new Error('SL rechazado'); }
        return this._place('sl', order);
      },
      placeOrder: async (order) => ({ oid: this._place('ioc', order) }),
    };
  }
}

/** WebSocket con las formas de mensaje de la documentación pública. */
class FakeHyperliquidWs {
  constructor() { this.received = []; this.snapshot = []; this.active = new Set(); }

  async start() {
    this.server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
    this.server.on('connection', (socket) => socket.on('message', (raw) => {
      const { method, subscription } = JSON.parse(raw);
      const key = JSON.stringify(subscription).toLowerCase();
      if (method === 'unsubscribe') this.active.delete(key);
      if (method !== 'subscribe') return;
      this.active.add(key);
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

  isActive(type, user) { return this.active.has(JSON.stringify({ type, user }).toLowerCase()); }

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

async function withRealtime(fn, { snapshot = [], szi = 0, hedges } = {}) {
  const originals = [
    [hedgeRegistry, 'onCreate'], [hedgeRegistry, 'get'], [hedgeRegistry, 'getAll'], [botRegistry, 'onCreate'], [hlRegistry, 'get'],
  ].map(([target, key]) => [target, key, target[key]]);
  const services = new Map();
  let onCreate;
  hedgeRegistry.onCreate = (callback) => { onCreate = callback; };
  hedgeRegistry.get = (_userId, accountId) => services.get(accountId) || null;
  hedgeRegistry.getAll = () => [...services.values()];
  let addBot;
  botRegistry.onCreate = (callback) => { addBot = callback; };
  hlRegistry.get = (_userId, accountId) => ({ address: services.get(accountId).account.address });

  const hl = new FakeHyperliquidWs();
  hl.snapshot = snapshot;
  config.hyperliquid.wsUrl = await hl.start();
  const server = http.createServer();
  const wss = createWsServer(server);
  const register = async (service) => { services.set(service.accountId, service); await onCreate(service); };
  const exchange = new FakeExchange();
  exchange.szi = szi;
  const service = createHedgeService(exchange, hedges);
  try {
    await register(service);
    hlWsClient.connect();
    await until(() => hl.subscriptionsOf('allMids') === 1, 'conexión');
    await fn({ hl, exchange, service, register, addBot, hedge: service.hedges.get(1) ?? buildHedge() });
  } finally {
    services.forEach((item) => item.stopMonitor());
    hlWsClient.ws?.removeAllListeners('close'); // que el cierre no programe otra conexión
    hlWsClient.disconnect();
    hlWsClient.isConnected = false;
    hlWsClient._reconnectAttempts = 0;
    hlWsClient.subscriptions = [];
    hlWsClient.subscribers.clear();
    hlWsClient.beforeUserSubscribe = null;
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
    hedge._ordersChangedAt = null;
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
    hedge._ordersChangedAt -= 60_000;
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

// --- Reparación del SL ---

test('si el SL falla tras la entrada, el siguiente ciclo del monitor lo repara', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    exchange.slRejections = 1;
    service.onFill(exchange.fill(ENTRY_OID));
    await until(() => hedge.error?.startsWith('SL pendiente'), 'SL rechazado');
    assert.equal(hedge.status, 'entry_filled_pending_sl');
    await service._monitorPositions();
    assert.equal(hedge.status, 'open_protected');
    assert.equal(exchange.count('sl'), 1);
  });
});

test('si el SL falla mientras el monitor leía las órdenes, ese mismo ciclo lo repara', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    exchange.slRejections = 1;
    const { tick, release } = await monitorWithOldOrders({
      exchange, service, fill: () => exchange.fill(ENTRY_OID), settled: () => hedge.error?.startsWith('SL pendiente'),
    });
    release();
    await tick;
    assert.equal(hedge.status, 'open_protected');
    assert.equal(exchange.count('sl'), 1);
  });
});

// --- Ritmo de re-entrada ---

function withMinCycle(t, ms) {
  const original = config.intervals.hedgeMinCycleMs;
  config.intervals.hedgeMinCycleMs = ms;
  t.after(() => { config.intervals.hedgeMinCycleMs = original; });
}

test('por defecto, unos 3 ciclos por minuto', () => {
  assert.equal(config.intervals.hedgeMinCycleMs, 20_000);
});

test('tras un ciclo corto la nueva entrada espera su turno, y ni el monitor la adelanta ni se duplica', async (t) => {
  withMinCycle(t, 600);
  await withRealtime(async ({ exchange, service }) => {
    const hedge = protectedHedge(exchange);
    hedge.entryPlacedAt = Date.now();
    service.hedges.set(1, hedge);
    service.onFill(exchange.fill(150));
    await until(() => hedge.cycles.length === 1, 'ciclo cerrado');
    await service._monitorPositions();
    await sleep(100);
    assert.equal(hedge.status, 'waiting');
    assert.equal(exchange.count('entry'), 0);
    assert.doesNotThrow(() => JSON.stringify(hedge), 'se envía al navegador');
    await until(() => hedge.status === 'entry_pending', 'entrada a su hora, sin esperar al monitor');
    await service._monitorPositions();
    await sleep(50);
    assert.equal(exchange.count('entry'), 1);
  });
});

test('el monitor no repone la entrada recién puesta a su hora por mirar órdenes anteriores', async (t) => {
  withMinCycle(t, 300);
  await withRealtime(async ({ exchange, service }) => {
    const hedge = protectedHedge(exchange);
    hedge.entryPlacedAt = Date.now();
    service.hedges.set(1, hedge);
    service.onFill(exchange.fill(150));
    await until(() => hedge.cycles.length === 1, 'ciclo cerrado');
    let release;
    const { getOpenOrders } = service.hl;
    service.hl.getOpenOrders = () => new Promise((resolve) => { release = () => resolve([]); });
    const tick = service._monitorPositions();
    service.hl.getOpenOrders = getOpenOrders;
    await until(() => hedge.status === 'entry_pending', 'entrada a su hora');
    release();
    await tick;
    assert.equal(exchange.count('entry'), 1);
  });
});

test('la espera no retrasa proteger una posición que aparece', async (t) => {
  withMinCycle(t, 60_000);
  await withRealtime(async ({ exchange, service }) => {
    const hedge = protectedHedge(exchange);
    hedge.entryPlacedAt = Date.now();
    service.hedges.set(1, hedge);
    service.onFill(exchange.fill(150));
    await until(() => hedge.cycles.length === 1, 'ciclo cerrado');
    hedge._flatAt = null; // ya no es la lectura atrasada de justo después del cierre
    exchange.szi = -1;
    await service._monitorPositions();
    await service._monitorPositions();
    assert.equal(hedge.status, 'open_protected');
    assert.deepEqual(exchange.sent.map(({ kind }) => kind), ['sl']);
  });
});

test('cancelar o detener durante la espera no deja una entrada pendiente de salir', async (t) => {
  withMinCycle(t, 200);
  for (const stop of [(service) => service.cancelHedge(1), (service) => service.stopMonitor()]) {
    await withRealtime(async ({ exchange, service }) => {
      const hedge = protectedHedge(exchange);
      hedge.entryPlacedAt = Date.now();
      service.hedges.set(1, hedge);
      service.onFill(exchange.fill(150));
      await until(() => hedge.cycles.length === 1, 'ciclo cerrado');
      await stop(service);
      await sleep(350);
      assert.equal(exchange.count('entry'), 0);
    });
  }
});

test('con 0 no hay espera, y el primer alta nunca espera', async (t) => {
  withMinCycle(t, 0);
  await withRealtime(async ({ exchange, service }) => {
    const hedge = protectedHedge(exchange);
    hedge.entryPlacedAt = Date.now();
    service.hedges.set(1, hedge);
    service.onFill(exchange.fill(150));
    await until(() => hedge.status === 'entry_pending', 'entrada inmediata');
    config.intervals.hedgeMinCycleMs = 60_000;
    service.hedges.clear();
    exchange.orders.clear();
    const created = await service.createHedge({ asset: 'BTC', entryPrice: 70_000, exitPrice: 71_000, size: 1, leverage: 5 });
    assert.equal(created.status, 'entry_pending');
    assert.equal(exchange.count('entry'), 2);
  });
});

// --- Lecturas atrasadas tras el SL ---

for (const via of ['WebSocket', 'monitor']) {
  test(`una posición atrasada justo después del SL (${via}) no se adopta ni registra otro ciclo`, async () => {
    await withRealtime(async ({ exchange, service }) => {
      const hedge = protectedHedge(exchange);
      service.hedges.set(1, hedge);
      const fill = exchange.fill(150);
      const { _finalizeCycle } = service;
      service._finalizeCycle = (...args) => { exchange.stale.szi = -1; return _finalizeCycle.apply(service, args); };
      if (via === 'monitor') await service._monitorPositions(); else service.onFill(fill);
      await until(() => hedge.cycles.length === 1, 'ciclo cerrado');
      await sleep(50);
      assert.equal(hedge.status, 'waiting');
      exchange.stale = {};
      await until(() => hedge.status === 'entry_pending', 'entrada al volver a mirar');
      assert.equal(hedge.cycles.length, 1);
      assert.deepEqual(exchange.sent.map(({ kind }) => kind), ['entry']);
    });
  });
}

test('si la posición sigue ahí pasado el margen, es real y se protege', async () => {
  await withRealtime(async ({ exchange, service }) => {
    const hedge = protectedHedge(exchange);
    service.hedges.set(1, hedge);
    const fill = exchange.fill(150);
    const { _finalizeCycle } = service;
    service._finalizeCycle = (...args) => { exchange.szi = -1; return _finalizeCycle.apply(service, args); };
    service.onFill(fill);
    await until(() => hedge.cycles.length === 1, 'ciclo cerrado');
    await sleep(50);
    hedge._flatAt -= 60_000;
    await service._monitorPositions();
    await service._monitorPositions();
    assert.equal(hedge.status, 'open_protected');
    assert.equal(hedge.cycles.length, 1);
    assert.equal(exchange.count('entry'), 0);
  });
});

// --- Direcciones ---

test('parar un bot no corta las ejecuciones de las coberturas de su misma wallet', async (t) => {
  const { getAccount } = accountsService;
  const { requestSync, ingestFills } = botFills;
  t.after(() => Object.assign(accountsService, { getAccount }) && Object.assign(botFills, { requestSync, ingestFills }));
  Object.assign(accountsService, { getAccount: async () => ({ address: ADDRESS }) });
  Object.assign(botFills, { requestSync: () => {}, ingestFills: async () => {} });
  for (const botFirst of [false, true]) {
    await withRealtime(async ({ hl, exchange, service, hedge, addBot, register }) => {
      const startBot = async () => {
        const bot = Object.assign(new EventEmitter(), { userId: 1, bot: { accountId: 10, status: 'active' } });
        addBot(bot);
        await until(() => hl.isActive('userFills', ADDRESS), 'bot suscrito');
        await sleep(20);
        return bot;
      };
      let bot;
      if (botFirst) {
        bot = await startBot();
        service.hedges.set(1, hedge);
        await register(service);
        service.emit('created', hedge);
      } else {
        bot = await startBot();
      }
      bot.bot.status = 'paused';
      bot.emit('status', bot.bot);
      await sleep(50);
      assert.equal(hl.isActive('userFills', ADDRESS), true);
      hl.sendFills([exchange.fill(ENTRY_OID)]);
      await until(() => hedge.status === 'open_protected', 'SL colocado');
    }, { hedges: botFirst ? [] : undefined });
  }
});

test('dos cuentas con la misma dirección reciben sus ejecuciones', async () => {
  await withRealtime(async ({ hl, exchange, hedge, register }) => {
    const twinExchange = new FakeExchange();
    const twin = createHedgeService(twinExchange, [buildHedge({ entryOid: 555 })], { accountId: 20 });
    await register(twin);
    hl.sendFills([exchange.fill(ENTRY_OID)]);
    await until(() => hedge.status === 'open_protected', 'SL de la primera');
    assert.equal(twinExchange.sent.length, 0);
  });
});

test('al cambiar la dirección de una cuenta se libera la anterior, también con el cupo lleno', async () => {
  await withRealtime(async ({ hl, exchange, service, register }) => {
    for (let n = 30; n < 39; n += 1) {
      await register(createHedgeService(exchange, [buildHedge()], { accountId: n, address: `0x${String(n).padStart(40, '0')}` }));
    }
    assert.equal(hl.isActive('userFills', OTHER_ADDRESS), false);
    service.account.address = OTHER_ADDRESS;
    await register(service);
    await until(() => hl.isActive('userFills', OTHER_ADDRESS), 'la nueva dirección entra');
    assert.equal(hl.isActive('userFills', ADDRESS), false);
    assert.equal(new Set(hlWsClient.subscriptions.filter(({ user }) => user).map(({ user }) => user)).size, 10);
  });
});

// --- Lecturas atrasadas tras una entrada ---

test('una entrada recién puesta que las órdenes aún no muestran no se repite', async () => {
  await withRealtime(async ({ exchange, service }) => {
    const hedge = protectedHedge(exchange);
    service.hedges.set(1, hedge);
    service.onFill(exchange.fill(150));
    await until(() => hedge.status === 'entry_pending', 'nueva entrada');
    hedge._ordersChangedAt -= 8_000;
    hedge._stopPlacedAt -= 8_000;
    exchange.stale.orders = [];
    await service._monitorPositions();
    assert.equal(exchange.count('entry'), 1);
    hedge._stopPlacedAt -= 8_000; // ya no puede ser un retraso: desapareció de verdad
    await service._monitorPositions();
    assert.equal(exchange.count('entry'), 2);
  });
});

test('una lectura sin posición justo después de confirmar la entrada no cierra el ciclo ni re-entra', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    service.onFill(exchange.fill(ENTRY_OID));
    await until(() => hedge.status === 'open_protected', 'SL colocado');
    hedge._ordersChangedAt -= 6_000;
    exchange.stale.szi = 0;
    await service._monitorPositions();
    assert.equal(hedge.status, 'open_protected');
    assert.equal(hedge.cycles.length, 0);
    hedge._openConfirmedAt -= 60_000; // cerrada por fuera de verdad
    await service._monitorPositions();
    assert.equal(hedge.cycles.length, 1);
  });
});

test('una IOC de rescate sin ejecutar se repone en el siguiente ciclo, como siempre', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    hedge._stopPlacedAt = Date.now() - 1_000;
    hedge.entryPlacedAt = Date.now() - 20_000;
    await service._reconcileTriggeredEntry(hedge, { currentPrice: 69_900 });
    assert.equal(exchange.count('ioc'), 1);
    await service._monitorPositions();
    assert.equal(exchange.count('entry'), 1);
  });
});

test('un SL ya ejecutado que las órdenes aún muestran no se reutiliza para la posición nueva', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    hedge.cycles.push({ cycleId: 1, exitFillOid: 150, exitFillTime: Date.now() });
    const fill = exchange.fill(ENTRY_OID);
    exchange.stale.orders = [{ oid: 150, coin: 'BTC', side: 'B', sz: '1', reduceOnly: true }];
    service.onFill(fill);
    await until(() => hedge.status === 'open_protected', 'SL colocado');
    assert.equal(exchange.count('sl'), 1);
    assert.equal(hedge.slOid, 200);
  });
});

test('un SL que sigue puesto tras un cierre sin ejecución conocida se reutiliza: no quedan dos', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    hedge.cycles.push({ cycleId: 1, exitFillOid: 150, exitFillTime: null });
    exchange.orders.set(150, { oid: 150, coin: 'BTC', side: 'B', sz: '1', reduceOnly: true });
    service.onFill(exchange.fill(ENTRY_OID));
    await until(() => hedge.status === 'open_protected', 'protegida');
    assert.equal(hedge.slOid, 150);
    assert.equal(exchange.count('sl'), 0);
  });
});

// --- Entrada rechazada porque el precio ya cruzó su nivel ---

function rejectEntries(service, getError) {
  const { placeTriggerEntry } = service.hl;
  service.hl.placeTriggerEntry = async (order) => {
    const err = getError();
    if (err) throw err;
    return placeTriggerEntry(order);
  };
}
const crossed = () => Object.assign(new Error('Trigger entry rechazada: Invalid TP/SL price. asset=0'), { code: 'INVALID_TRIGGER_PRICE' });

for (const status of ['waiting', 'entry_pending']) {
  test(`con el precio al otro lado de la entrada (${status}) se reintenta sin pasar a error, se avisa una vez y entra al volver`, async () => {
    await withRealtime(async ({ exchange, service, hedge }) => {
      Object.assign(hedge, { status, entryOid: null });
      exchange.orders.clear();
      const notified = [];
      service.on('error', (_hedge, err) => notified.push(err.message));
      let err = crossed;
      rejectEntries(service, () => err());
      for (let i = 0; i < 12; i += 1) await service._monitorPositions();
      assert.equal(hedge.status, status);
      assert.match(hedge.error, /precio ya cruzó.*70000/);
      assert.equal(notified.length, 1);
      assert.equal(exchange.sent.length, 0, 'sin órdenes a mercado');

      exchange.mid = 70_100;
      err = () => new Error('HTTP 502'); // un fallo suelto en medio no abre otro episodio
      await service._monitorPositions();
      exchange.mid = 69_900;
      await service._monitorPositions();
      assert.match(hedge.error, /precio ya cruzó/);
      assert.equal(notified.length, 1);

      exchange.mid = 70_100;
      err = () => null;
      await service._monitorPositions();
      assert.equal(hedge.status, 'entry_pending');
      assert.equal(hedge.error, null);
      assert.deepEqual(exchange.sent.map(({ kind }) => kind), ['entry']);

      Object.assign(hedge, { status, entryOid: null }); // otro episodio
      exchange.orders.clear();
      err = crossed;
      await service._monitorPositions();
      assert.equal(notified.length, 2);
    });
  });
}

test('un rechazo por precio reinicia la cuenta de fallos, y un problema que dura llega a error', async () => {
  await withRealtime(async ({ exchange, service, hedge }) => {
    Object.assign(hedge, { status: 'waiting', entryOid: null });
    exchange.orders.clear();
    const other = () => new Error('Trigger entry rechazada: Insufficient margin to place order.');
    let err = other;
    rejectEntries(service, () => err());
    const passes = async (n) => { for (let i = 0; i < n; i += 1) await service._monitorPositions(); };
    await passes(7);
    err = crossed;
    await passes(3);
    exchange.mid = 70_100;
    err = other;
    await passes(7);
    assert.equal(hedge.status, 'waiting');
    await passes(1);
    assert.equal(hedge.status, 'error');
  });
});

// --- Acciones firmadas mientras el precio no vuelve ---

/** Sin red ni esperas, con el reloj en la mano: cada pase del monitor son 10 s. */
function monitorOverHours(t, { direction = 'short', mid, rejects = (price, entry) => (direction === 'short' ? price <= entry : price >= entry) } = {}) {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const market = { mid, signed: [], midReads: 0, orders: [] };
  const sign = (kind) => market.signed.push({ kind, at: now });
  const hl = {
    getOpenOrders: async () => market.orders,
    getPosition: async () => null,
    getUserFills: async () => [],
    getAllMids: async () => {
      market.midReads += 1;
      if (market.mid === null) throw new Error('HTTP caído');
      return { BTC: String(market.mid) };
    },
    getAssetMeta: async () => ({ index: 0, szDecimals: 2 }),
    updateLeverage: async () => sign('leverage'),
    cancelOrder: async () => sign('cancel'),
    placeOrder: async () => { sign('ioc'); return { oid: 1 }; },
    placeTriggerEntry: async (order) => {
      sign('entry');
      if (market.mid === null || rejects(market.mid, Number(order.triggerPx))) throw crossed();
      market.orders = [{ oid: 900, coin: 'BTC', side: order.isBuy ? 'B' : 'A', sz: '1', reduceOnly: false }];
      return 900;
    },
  };
  const start = (hedge) => {
    const service = createHedgeService({ client: () => hl }, [hedge]);
    market.notified = 0;
    service.on('error', () => { market.notified += 1; });
    return service;
  };
  const hedge = buildHedge({ direction, status: 'waiting', entryOid: null, exitPrice: direction === 'short' ? 71_000 : 69_000 });
  const pass = async (service, n = 1) => { for (let i = 0; i < n; i += 1) { now += 10_000; await service._monitorPositions(); } };
  return { market, hedge, start, pass, advance: (ms) => { now += ms; } };
}
const DAY_PASSES = 24 * 360;

for (const [direction, past, back] of [['short', 69_000, 70_100], ['long', 71_000, 69_900]]) {
  test(`24 h con el precio al otro lado (${direction}): un solo intento, y entra en el primer pase al volver`, async (t) => {
    const { market, hedge, start, pass } = monitorOverHours(t, { direction, mid: past });
    const service = start(hedge);
    await pass(service, DAY_PASSES);
    t.diagnostic(`acciones firmadas en 24 h (${direction}): ${market.signed.length}`);
    assert.deepEqual(market.signed.map(({ kind }) => kind), ['leverage', 'entry']);
    assert.equal(hedge.status, 'waiting');
    assert.match(hedge.error, /precio ya cruzó/);
    assert.equal(market.notified, 1);
    market.mid = back;
    await pass(service);
    assert.equal(hedge.status, 'entry_pending');
    assert.equal(hedge.entryOid, 900);
    assert.equal(market.signed.length, 4);
  });
}

test('sin poder leer el precio no se envía nada, y se vuelve a mirar en el pase siguiente', async (t) => {
  const { market, hedge, start, pass } = monitorOverHours(t, { mid: 69_000 });
  const service = start(hedge);
  await pass(service, 2);
  market.mid = null;
  await pass(service, 100);
  assert.equal(market.signed.length, 2);
  assert.equal(hedge.status, 'waiting');
  market.mid = 70_100;
  await pass(service);
  assert.equal(hedge.status, 'entry_pending');
});

test('un reinicio en mitad del episodio cuesta un solo intento más', async (t) => {
  const { market, hedge, start, pass } = monitorOverHours(t, { mid: 69_000 });
  await pass(start(hedge), DAY_PASSES / 2);
  const saved = Object.fromEntries(Object.entries(hedge).filter(([key]) => !key.startsWith('_')));
  const service = start(saved);
  await pass(service, DAY_PASSES / 2);
  assert.equal(market.signed.length, 4);
  market.mid = 70_100;
  await pass(service);
  assert.equal(saved.status, 'entry_pending');
});

test('si el precio parece bueno y aun así se rechaza, pasan al menos 60 s entre intentos', async (t) => {
  const { market, hedge, start, pass } = monitorOverHours(t, { mid: 70_100, rejects: () => true });
  const service = start(hedge);
  await pass(service, 360);
  const entries = market.signed.filter(({ kind }) => kind === 'entry').map(({ at }) => at);
  assert.ok(entries.length > 30, 'no deja de intentarlo');
  // El segundo es el primero que se hace mirando antes el precio.
  entries.slice(2).forEach((at, i) => assert.ok(at - entries[i + 1] >= 60_000));
  assert.equal(market.signed.length, entries.length * 2, 'el apalancamiento tampoco sale antes');
  assert.match(hedge.error, /aunque el precio/);
});

test('con un precio recién llegado por WebSocket no se pregunta por HTTP; con uno viejo, sí', async (t) => {
  const { market, hedge, start, pass, advance } = monitorOverHours(t, { mid: 69_000 });
  const service = start(hedge);
  await pass(service);
  const reads = market.midReads;
  advance(8_000);
  service.onPriceUpdate('BTC', 69_000);
  await service._monitorPositions();
  assert.equal(market.midReads, reads);
  advance(60_000);
  await service._monitorPositions();
  assert.equal(market.midReads, reads + 1);
  assert.equal(market.signed.length, 2);
});

test('mover la entrada a otro nivel se intenta en el momento', async (t) => {
  const { market, hedge, start, pass } = monitorOverHours(t, { mid: 69_000 });
  const service = start(hedge);
  await pass(service, 5);
  await service.retargetPendingHedge(1, { entryPrice: 68_000, exitPrice: 69_500 });
  assert.equal(hedge.status, 'entry_pending');
  assert.equal(market.signed.filter(({ kind }) => kind === 'entry').length, 2);
});

test('la espera por el precio no impide proteger una posición que aparece', async (t) => {
  const { hedge, start, pass } = monitorOverHours(t, { mid: 69_000 });
  const service = start(hedge);
  await pass(service, 3);
  service.hl.getPosition = async () => ({ szi: '-1', entryPx: '69000', unrealizedPnl: '0' });
  await pass(service);
  assert.equal(hedge.status, 'entry_filled_pending_sl');
});

test('un activo que Hyperliquid escribe con minúsculas (kPEPE) también encuentra su precio', async (t) => {
  for (const source of ['HTTP', 'WebSocket']) {
    const { market, hedge, start, pass } = monitorOverHours(t, { mid: 69_000 });
    hedge.asset = 'KPEPE';
    const service = start(hedge);
    service.hl.getAllMids = async () => ({ kPEPE: source === 'HTTP' ? String(market.mid) : 'x' });
    await pass(service, 3);
    market.mid = 70_100;
    const { getOpenOrders } = service.hl;
    service.hl.getOpenOrders = async () => { if (source === 'WebSocket') service.onPriceUpdate('kPEPE', market.mid); return getOpenOrders(); };
    await pass(service);
    assert.equal(hedge.status, 'entry_pending', source);
    t.mock.restoreAll();
  }
});

test('si tras un rechazo con buen precio el precio cruza, el motivo cambia y la vuelta no espera otro minuto', async (t) => {
  let refuse = true;
  const { market, hedge, start, pass } = monitorOverHours(t, { mid: 70_100, rejects: () => refuse });
  const service = start(hedge);
  await pass(service, 3);
  assert.match(hedge.error, /aunque el precio/);
  market.mid = 69_000;
  await pass(service, 10);
  assert.match(hedge.error, /precio ya cruzó/);
  refuse = false;
  market.mid = 70_100;
  await pass(service);
  assert.equal(hedge.status, 'entry_pending');
});

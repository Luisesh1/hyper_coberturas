/**
 * wsServer.js
 *
 * Servidor WebSocket con autenticación JWT por usuario.
 * - Autentica la conexión por query param ?token=...
 * - Asocia cada socket con su userId
 * - Retransmite hedge_event, bot_event y lab_event solo al usuario propietario
 * - Suscribe userFills por wallet con coberturas y lleva cada ejecución a su HedgeService
 * - Suscribe userFills por wallet de cada bot vivo, si hay sitio, para registrar sus ejecuciones
 */

const WebSocket = require('ws');
const url       = require('url');
const hlWsClient   = require('./hyperliquidWs');
const hedgeRegistry = require('../services/hedge.registry');
const hlRegistry    = require('../services/hyperliquid.registry');
const botRegistry   = require('../services/bot.registry');
const botFills      = require('../services/lab/bot-fills.service');
const botOperations = require('../services/lab/bot-operations.service');
const accountsService = require('../services/hyperliquid-accounts.service');
const authService   = require('../services/auth.service');
const db            = require('../db');
const config        = require('../config');
const logger        = require('../services/logger.service');
const labEvents     = require('../services/lab/lab-events');
const shadowRuntime = require('../services/lab/shadow-runtime');
const devLogSink    = require('../services/dev-log-sink.service');
const optionsAccountStream = require('../services/options/options-account-stream.service');

const HEDGE_FEED = 'userFills';
const HL_MAX_USERS = 10;                // direcciones distintas que admite Hyperliquid por IP
const CLIENT_PING_INTERVAL_MS = 20_000;
const WS_AUTH_TIMEOUT_MS = 5_000;       // tiempo máximo para autenticar tras conexión
const WS_MAX_MSG_PER_MIN = 60;          // rate limit por conexión
// Lo mas grande que manda el cliente es `auth` con su token: unos 1,7 KB con usuario
// y nombre al maximo de la tabla. Un frame mayor cierra esa conexion con 1009 antes
// de leerlo entero (la libreria `ws` admite 100 MiB por defecto).
const WS_MAX_PAYLOAD_BYTES = 16 * 1024;
// Hyperliquid admite 10 direcciones distintas por IP en las suscripciones de
// usuario. Los bots usan pocas y solo si sobran: las coberturas van primero, y las
// ejecuciones de un bot sin suscripción las recoge el repaso por HTTP.
const BOT_FEED = 'userFills';
const MAX_BOT_WALLETS = 3;
const MAX_WALLETS_WITH_BOTS = 7;
const BOT_FILLS_STARTUP_DELAY_MS = 20_000;
const attachedHedgeServices = new WeakSet();
const attachedBotRuntimes = new WeakSet();

function normalizeAddress(address) {
  return String(address || '').trim().toLowerCase();
}

/** Envía un mensaje JSON a todos los sockets del usuario indicado */
function broadcastToUser(wss, userId, payload) {
  const data = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN && client.userId === userId) {
      client.send(data);
    }
  });
}

/** Adjunta los eventos de un HedgeService al WS server */
function attachHedgeEvents(wss, hedgeSvc, deps = {}) {
  const { registerAsset, refreshHedgeFeeds } = deps;
  if (attachedHedgeServices.has(hedgeSvc)) return;
  attachedHedgeServices.add(hedgeSvc);

  if (typeof hedgeSvc.getAll === 'function' && registerAsset) {
    hedgeSvc.getAll().forEach((hedge) => registerAsset(hedgeSvc, hedge?.asset));
  }

  const userId = hedgeSvc.userId;
  hedgeSvc.on('created',      (h)         => {
    registerAsset?.(hedgeSvc, h?.asset);
    refreshHedgeFeeds?.();
    broadcastToUser(wss, userId, { type: 'hedge_event', event: 'created', hedge: h });
  });
  hedgeSvc.on('updated',      (h)         => broadcastToUser(wss, userId, { type: 'hedge_event', event: 'updated',      hedge: h }));
  hedgeSvc.on('opened',       (h)         => broadcastToUser(wss, userId, { type: 'hedge_event', event: 'opened',       hedge: h }));
  hedgeSvc.on('reconciled',   (h)         => broadcastToUser(wss, userId, { type: 'hedge_event', event: 'reconciled',   hedge: h }));
  hedgeSvc.on('protection_missing', (h)   => broadcastToUser(wss, userId, { type: 'hedge_event', event: 'protection_missing', hedge: h }));
  hedgeSvc.on('partial_coverage', (h, payload) => broadcastToUser(wss, userId, { type: 'hedge_event', event: 'partial_coverage', hedge: h, payload }));
  hedgeSvc.on('cycleComplete',(h, cycle)  => broadcastToUser(wss, userId, { type: 'hedge_event', event: 'cycleComplete', hedge: h, cycle }));
  hedgeSvc.on('cancelled',    (h)         => broadcastToUser(wss, userId, { type: 'hedge_event', event: 'cancelled',    hedge: h }));
  hedgeSvc.on('error',        (h, err)    => broadcastToUser(wss, userId, { type: 'hedge_event', event: 'error',        hedge: h, message: err.message }));
}

function attachBotEvents(wss, botRuntime) {
  if (attachedBotRuntimes.has(botRuntime)) return;
  attachedBotRuntimes.add(botRuntime);
  const userId = botRuntime.userId;
  botRuntime.on('status', (bot) => broadcastToUser(wss, userId, { type: 'bot_event', event: 'status', bot }));
  botRuntime.on('evaluated', (bot, payload) => broadcastToUser(wss, userId, { type: 'bot_event', event: 'evaluated', bot, payload }));
  botRuntime.on('run', (bot, run) => broadcastToUser(wss, userId, { type: 'bot_event', event: 'run', bot, run }));
  botRuntime.on('runtime_error', (bot, err) => broadcastToUser(wss, userId, {
    type: 'bot_event',
    event: 'error',
    bot,
    message: err.message,
  }));
  botRuntime.on('runtime_warning', (bot, payload) => broadcastToUser(wss, userId, {
    type: 'bot_event',
    event: 'runtime_warning',
    bot,
    payload,
    message: payload.message,
  }));
  botRuntime.on('runtime_retry_scheduled', (bot, payload) => broadcastToUser(wss, userId, {
    type: 'bot_event',
    event: 'runtime_retry_scheduled',
    bot,
    payload,
    message: payload.message,
  }));
  botRuntime.on('runtime_fallback_applied', (bot, payload) => broadcastToUser(wss, userId, {
    type: 'bot_event',
    event: 'runtime_fallback_applied',
    bot,
    payload,
    message: payload.message,
  }));
  botRuntime.on('runtime_recovered', (bot, payload) => broadcastToUser(wss, userId, {
    type: 'bot_event',
    event: 'runtime_recovered',
    bot,
    payload,
    message: payload.message,
  }));
  botRuntime.on('runtime_paused', (bot, payload) => broadcastToUser(wss, userId, {
    type: 'bot_event',
    event: 'runtime_paused',
    bot,
    payload,
    message: payload.message,
  }));
}

async function bootstrapUserRuntime(wss, userId) {
  const { registerAsset } = wss._routing || {};
  const hedgeServices = await hedgeRegistry.getOrCreateAllForUser(userId);
  const botRuntimes = await botRegistry.getOrCreateActiveForUser(userId);

  for (const hedgeSvc of hedgeServices) {
    attachHedgeEvents(wss, hedgeSvc, { registerAsset });
  }

  for (const botRuntime of botRuntimes) {
    attachBotEvents(wss, botRuntime);
  }

  return [...hedgeServices, ...botRuntimes];
}

/**
 * Carga todos los usuarios activos, inicializa sus registries y suscribe userEvents.
 * Llamado desde index.js al arrancar.
 */
async function loadActiveUsers(wss) {
  const { rows } = await db.query(
    "SELECT id FROM users WHERE active = true"
  );

  for (const { id: userId } of rows) {
    try {
      await bootstrapUserRuntime(wss, userId);
    } catch (err) {
      logger.error('ws_user_init_failed', { userId, error: err.message });
    }
  }
  // Sin esperar, y no lanza: las coberturas arrancan después y no dependen de esto.
  botFills.syncOpenPositions(BOT_FILLS_STARTUP_DELAY_MS);
}

function createWsServer(httpServer) {
  const wss = new WebSocket.Server({ server: httpServer, path: '/ws', maxPayload: WS_MAX_PAYLOAD_BYTES });
  const hedgeServicesByAsset = new Map();
  const hedgeFeeds = new Map(); // dirección suscrita -> cuentas con coberturas
  const liveBots = new Map(); // runtime -> { address, userId, accountId }
  let followed = new Set(); // direcciones de bots suscritas

  function registerAsset(hedgeSvc, asset) {
    const normalizedAsset = String(asset || '').trim().toUpperCase();
    if (!normalizedAsset) return;
    if (!hedgeServicesByAsset.has(normalizedAsset)) {
      hedgeServicesByAsset.set(normalizedAsset, new Set());
    }
    hedgeServicesByAsset.get(normalizedAsset).add(hedgeSvc);
  }

  /**
   * Sigue las ejecuciones de las cuentas con coberturas (sin ellas no ocupan sitio)
   * mientras queden direcciones, y suelta las que ya no lo necesitan. Sin
   * suscripción las recoge el monitor.
   */
  function refreshHedgeFeeds() {
    const wanted = new Map();
    for (const hedgeSvc of hedgeRegistry.getAll()) {
      const { userId, accountId } = hedgeSvc;
      if (!hedgeSvc.getAll().some(({ status }) => status !== 'cancelled')) continue;
      const user = normalizeAddress(hlRegistry.get(userId, accountId)?.address);
      if (user) wanted.set(user, [...(wanted.get(user) || []), { userId, accountId }]);
    }
    try {
      const dropped = [...hedgeFeeds.keys()].filter((user) => !wanted.has(user));
      for (const user of dropped) {
        hedgeFeeds.delete(user);
        hlWsClient.unsubscribe({ type: 'userEvents', user });
        if (!followed.has(user)) hlWsClient.unsubscribe({ type: HEDGE_FEED, user });
      }
      if (dropped.length) refreshBotWallets();
      for (const [user, accounts] of wanted) {
        if (!hedgeFeeds.has(user)) {
          const users = new Set(hlWsClient.subscriptions.filter((item) => item.user).map((item) => normalizeAddress(item.user)));
          if (!users.has(user) && users.size >= HL_MAX_USERS) {
            logger.warn('ws_hedge_fills_not_subscribed', { accounts, users: users.size });
            continue;
          }
          // `userEvents` no se usa (llega por el canal `user`, sin dirección): reserva
          // el sitio de la cobertura frente a los bots.
          hlWsClient.subscribe({ type: 'userEvents', user });
          hlWsClient.subscribe({ type: HEDGE_FEED, user });
          logger.info('ws_hedge_fills_subscribed', { accounts, address: user });
        }
        hedgeFeeds.set(user, accounts);
      }
    } catch (err) {
      logger.error('ws_hedge_fills_subscribe_failed', { error: err.message });
    }
  }

  /** Ejecuciones a los HedgeService de la dirección. La foto inicial es historia: no se usa. */
  function routeHedgeFills(data) {
    if (!Array.isArray(data?.fills) || data.isSnapshot) return;
    for (const { userId, accountId } of hedgeFeeds.get(normalizeAddress(data.user)) || []) {
      try {
        const hedgeSvc = hedgeRegistry.get(userId, accountId);
        if (hedgeSvc) data.fills.forEach((fill) => hedgeSvc.onFill(fill));
      } catch (err) {
        logger.error('ws_hedge_fills_failed', { userId, accountId, error: err.message });
      }
    }
  }

  /**
   * Suscribe y desuscribe las wallets de bots según los bots vivos y el sitio que
   * dejan las demás suscripciones de usuario, que van siempre primero. `incoming`:
   * dirección que está a punto de suscribir otro.
   */
  function refreshBotWallets(incoming) {
    const others = new Set(hlWsClient.subscriptions.filter(({ type, user }) => user && type !== BOT_FEED).map(({ user }) => normalizeAddress(user)));
    if (incoming) others.add(normalizeAddress(incoming));
    const wanted = [...new Set([...liveBots.values()].map(({ address }) => address))];
    const next = new Set();
    let used = 0;
    for (const address of [...wanted.filter((item) => followed.has(item)), ...wanted.filter((item) => !followed.has(item))]) {
      const isFree = others.has(address);
      if (!isFree && (used >= MAX_BOT_WALLETS || others.size + used >= MAX_WALLETS_WITH_BOTS)) continue;
      if (!isFree) used += 1;
      next.add(address);
    }
    const dropped = [...followed].filter((address) => !next.has(address));
    const added = [...next].filter((address) => !followed.has(address));
    followed = next;
    for (const user of dropped.filter((address) => !hedgeFeeds.has(address))) hlWsClient.unsubscribe({ type: BOT_FEED, user });
    for (const user of added) hlWsClient.subscribe({ type: BOT_FEED, user });
    if (wanted.length > next.size && (dropped.length || added.length)) logger.warn('bot_fills_not_subscribed', { wallets: wanted.length, followed: next.size });
  }

  /**
   * Sigue las ejecuciones de la cuenta de un bot mientras esté activo o tenga una
   * posición. Por `userFills`, que trae la dirección en cada mensaje y tiene su
   * propio canal: no pasa por las coberturas.
   */
  async function followBotFills(runtime) {
    const isLive = () => !runtime.destroyed && (runtime.bot.status === 'active' || Boolean(runtime.managed));
    const { userId } = runtime;
    const { accountId } = runtime.bot;
    try {
      if (!isLive()) {
        if (liveBots.delete(runtime)) refreshBotWallets();
        return;
      }
      if (liveBots.get(runtime)?.accountId === accountId) return;
      const address = normalizeAddress((await accountsService.getAccount(userId, accountId)).address);
      if (!isLive() || runtime.bot.accountId !== accountId) return; // cambió entretanto: ya se avisó
      liveBots.set(runtime, { address, userId, accountId });
      refreshBotWallets();
    } catch (err) {
      logger.warn('bot_fills_subscribe_failed', { userId, accountId, error: err.message });
    }
  }

  // Antes de que una cobertura suscriba una wallet nueva, las de bots le dejan sitio.
  hlWsClient.beforeUserSubscribe = refreshBotWallets;

  wss._routing = { registerAsset };

  hedgeRegistry.onCreate(async (hedgeSvc) => {
    attachHedgeEvents(wss, hedgeSvc, { registerAsset, refreshHedgeFeeds });
    refreshHedgeFeeds();
  });

  botRegistry.onCreate((botRuntime) => {
    attachBotEvents(wss, botRuntime);
    followBotFills(botRuntime);
    botFills.requestSync({ userId: botRuntime.userId, accountId: botRuntime.bot.accountId }, BOT_FILLS_STARTUP_DELAY_MS);
    // Pudo activarse, pararse, cerrar su posición o, estando parado, cambiar de cuenta.
    botRuntime.on('status', () => followBotFills(botRuntime));
    botRuntime.on('destroyed', () => followBotFills(botRuntime));
  });

  const stopLabEvents = labEvents.subscribe((userId, payload) => broadcastToUser(wss, userId, payload));
  wss.on('close', stopLabEvents);
  // Las sombras, como las pruebas del laboratorio: solo a su dueño.
  const stopShadowEvents = shadowRuntime.subscribe((userId, payload) => broadcastToUser(wss, userId, payload));
  wss.on('close', stopShadowEvents);
  // Fills nuevos de un bot: solo el aviso, a su dueño. Quien tenga el bot en la gráfica pide sus operaciones.
  const stopFillEvents = botFills.onStored(({ userId, botId }) => broadcastToUser(wss, userId, { type: 'bot_operations', botId }));
  wss.on('close', stopFillEvents);
  // Un bot editado (activo, versión): lo mismo, para que la gráfica no siga con lo de antes.
  const stopBotChanges = botOperations.onChanged(({ userId, botId }) => broadcastToUser(wss, userId, { type: 'bot_operations', botId }));
  wss.on('close', stopBotChanges);

  // Suscribir feed global de precios
  hlWsClient.subscribe({ type: 'allMids' });

  // Distribuir mensajes HL: precios a todos, fills al hedge service correcto
  hlWsClient.addSubscriber((hlMessage) => {
    if (hlMessage?.channel === 'userFills') routeHedgeFills(hlMessage.data);

    // Retransmitir precios a todos los clientes autenticados + reacción en tiempo real
    if (hlMessage?.channel === 'allMids') {
      // Notificar solo a los HedgeService que siguen assets presentes en el tick.
      const mids = hlMessage?.data?.mids || {};
      for (const [asset, priceStr] of Object.entries(mids)) {
        const listeners = hedgeServicesByAsset.get(String(asset || '').toUpperCase());
        if (!listeners || listeners.size === 0) continue;
        const price = parseFloat(priceStr);
        if (!(price > 0)) continue;
        for (const svc of listeners) {
          svc.onPriceUpdate(asset, price);
        }
      }

      // Retransmitir al frontend
      const data = JSON.stringify({ type: 'hl_message', data: hlMessage });
      wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN && client.userId) {
          client.send(data);
        }
      });
    }

    // Ejecuciones de las wallets de bots. La cuenta y el usuario salen de aquí, no del mensaje.
    if (hlMessage?.channel === BOT_FEED) {
      const user = normalizeAddress(hlMessage.data?.user);
      const fills = hlMessage.data?.fills;
      if (!Array.isArray(fills) || fills.length === 0) return;
      const accounts = new Map([...liveBots.values()].filter(({ address }) => address === user)
        .map(({ userId, accountId }) => [accountId, { userId, accountId }]));
      for (const account of accounts.values()) void botFills.ingestFills({ ...account, fills });
    }
  });

  // Heartbeat
  const heartbeat = setInterval(() => {
    wss.clients.forEach((client) => {
      if (client.isAlive === false) { client.terminate(); return; }
      client.isAlive = false;
      client.ping();
    });
  }, CLIENT_PING_INTERVAL_MS);

  wss.on('close', () => clearInterval(heartbeat));

  // --- Validar origen (solo acepta orígenes conocidos) ---
  function isAllowedOrigin(req) {
    if (config.server.nodeEnv !== 'production') return true;
    const origin = req.headers.origin;
    if (!origin) return true; // conexiones sin Origin (ej: server-to-server)
    const allowed = config.server.clientUrl;
    return origin === allowed;
  }

  // Con las sesiones cerradas (contraseña cambiada o persona desactivada), también sus
  // conexiones: el cliente vuelve a entrar con su token nuevo, o no entra.
  const stopListening = authService.onSessionsRevoked((userId) => {
    wss.clients.forEach((client) => {
      if (client.userId === userId) client.close(4001, 'Session revoked');
    });
  });
  wss.on('close', stopListening);

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    // Validar origen en producción
    if (!isAllowedOrigin(req)) {
      ws.close(4003, 'Origin not allowed');
      return;
    }

    // Rate limiting por conexión
    ws._msgCount = 0;
    ws._msgWindowStart = Date.now();

    async function authenticateSocket(token) {
      try {
        const user = await authService.validateSessionToken(token);
        ws.userId = user.id;
        ws.userRole = user.role;
        ws.userName = user.name;
        ws._authenticated = true;
        clearTimeout(ws._authTimeout);
        finishAuth(ws);
      } catch (err) {
        const message = err?.message === 'Sesión inválida' ? 'Sesión inválida' : 'Token inválido';
        ws.send(JSON.stringify({ type: 'error', message }));
        ws.close(4001, 'Unauthorized');
      }
    }

    // Compatibilidad: aceptar token por query param O por primer mensaje (auth)
    const { query: q } = url.parse(req.url, true);
    if (q.token) {
      void authenticateSocket(q.token);
    } else {
      // Esperar primer mensaje tipo { type: 'auth', token: '...' }
      ws._authenticated = false;
      ws._authTimeout = setTimeout(() => {
        if (!ws._authenticated) {
          ws.send(JSON.stringify({ type: 'error', message: 'Autenticación requerida' }));
          ws.close(4001, 'Auth timeout');
        }
      }, WS_AUTH_TIMEOUT_MS);
    }

    ws.on('message', (rawData) => {
      // Rate limiting
      const now = Date.now();
      if (now - ws._msgWindowStart > 60_000) {
        ws._msgCount = 0;
        ws._msgWindowStart = now;
      }
      ws._msgCount++;
      if (ws._msgCount > WS_MAX_MSG_PER_MIN) {
        ws.send(JSON.stringify({ type: 'error', message: 'Rate limit excedido' }));
        return;
      }

      try {
        const msg = JSON.parse(rawData.toString());

        // Si aún no está autenticado, solo aceptar mensajes de auth
        if (!ws.userId) {
          if (msg.type === 'auth' && msg.token) {
            void authenticateSocket(msg.token);
          } else {
            ws.send(JSON.stringify({ type: 'error', message: 'Autenticación requerida' }));
          }
          return;
        }

        handleClientMessage(ws, msg);
      } catch {
        ws.send(JSON.stringify({ type: 'error', message: 'JSON invalido' }));
      }
    });

    ws.on('close', () => {
      clearTimeout(ws._authTimeout);
      ws._optionsAccountUnsub?.();
      ws._optionsAccountUnsub = null;
      if (ws.userId) logger.info('ws_client_disconnected', { userId: ws.userId });
    });

    ws.on('error', (err) => {
      // Un mensaje por encima de maxPayload lo manda el cliente (`ws` ya cerró con 1009):
      // aviso, no error, para que un script no llene los logs de errores.
      const tooLarge = err?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH';
      logger[tooLarge ? 'warn' : 'error']('ws_client_error', { userId: ws.userId || null, error: err.message, code: err?.code });
    });
  });

  function finishAuth(ws) {
    logger.info('ws_client_connected', { userId: ws.userId });
    ws.send(JSON.stringify({
      type: 'connected',
      message: 'Conectado al bot de Hyperliquid',
      timestamp: Date.now(),
    }));

    // Suscripción al stream de logs de desarrollo. Solo se engancha en
    // modo dev (en prod el sink es no-op y `on()` devuelve un unsubscribe
    // vacío). Se desengancha automáticamente cuando el socket cierra.
    if (devLogSink.isEnabled()) {
      const handleEntry = (entry) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          ws.send(JSON.stringify({ type: 'dev_log_event', entry }));
        } catch {
          // noop: el siguiente entry intentará de nuevo
        }
      };
      const unsubscribe = devLogSink.on('entry', handleEntry);
      ws.on('close', () => { try { unsubscribe(); } catch { /* noop */ } });
    }
  }

  logger.info('ws_server_ready');
  return wss;
}

function handleClientMessage(ws, msg) {
  switch (msg.type) {
    case 'ping':
      ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
      break;

    // Cuenta de Binance Opciones en tiempo real (un stream por usuario,
    // compartido por todas sus pestañas).
    case 'options_account_subscribe': {
      if (ws._optionsAccountUnsub) break;
      ws._optionsAccountUnsub = optionsAccountStream.subscribe(ws.userId, (data) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({ type: 'options_account', data }));
      });
      break;
    }

    case 'options_account_unsubscribe':
      ws._optionsAccountUnsub?.();
      ws._optionsAccountUnsub = null;
      break;

    case 'subscribe': {
      const subscription = buildSubscription(msg);
      if (subscription) {
        hlWsClient.subscribe(subscription);
        ws.send(JSON.stringify({ type: 'subscribed', feed: msg.feed, coin: msg.coin }));
      } else {
        ws.send(JSON.stringify({ type: 'error', message: `Feed desconocido: ${msg.feed}` }));
      }
      break;
    }

    case 'unsubscribe': {
      const subscription = buildSubscription(msg);
      if (subscription) {
        hlWsClient.unsubscribe(subscription);
        ws.send(JSON.stringify({ type: 'unsubscribed', feed: msg.feed, coin: msg.coin }));
      }
      break;
    }

    default:
      ws.send(JSON.stringify({ type: 'error', message: `Tipo desconocido: ${msg.type}` }));
  }
}

function buildSubscription(msg) {
  switch (msg.feed) {
    case 'allMids':    return { type: 'allMids' };
    case 'trades':     return msg.coin ? { type: 'trades', coin: msg.coin } : null;
    case 'l2Book':     return msg.coin ? { type: 'l2Book', coin: msg.coin } : null;
    case 'userEvents': return { type: 'userEvents', user: msg.user };
    default:           return null;
  }
}

module.exports = { createWsServer, loadActiveUsers, attachHedgeEvents };

/**
 * El servidor de verdad (API, cola, ejecutor de scripts, Postgres y WebSocket) con las velas
 * inventadas y sin salida a internet: ningún exchange, RPC ni cuenta. Solo arranca lo del
 * Laboratorio, no los bucles de coberturas. Crea su propio esquema en la base y lo borra.
 *
 *   BOTS_TEST_DATABASE_URL=postgres://… node e2e/helpers/lab-server.js <client/dist> <puerto>
 */
const net = require('node:net');
const path = require('node:path');

const [dist, port] = [path.resolve(process.argv[2]), Number(process.argv[3])];
const databaseUrl = process.env.BOTS_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('Falta BOTS_TEST_DATABASE_URL: una base desechable');
Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'solo-para-esta-prueba', SETTINGS_ENCRYPTION_KEY: 'solo-para-esta-prueba', STRATEGY_RUNNER_MODE: 'embedded', BOTS_LIVE_ACTIVATION_ENABLED: 'false' });

// Lo que no sea esta máquina se corta: si algo intentara salir, la prueba lo notaría.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function localOnly(...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof options === 'object' ? options.host : args[1];
  if (!options.path && host && !['localhost', '127.0.0.1', '::1'].includes(host)) {
    console.error(`salida bloqueada: ${host}`);
    process.nextTick(() => this.destroy(new Error(`salida bloqueada: ${host}`)));
    return this;
  }
  return connect.apply(this, args);
};

const SERVER = path.join(__dirname, '../../server');
const load = (file) => require(path.join(SERVER, file));
const express = require(path.join(SERVER, 'node_modules/express'));

/** Onda de precios: la misma vela siempre que se pida la misma hora. */
function candlesBetween(startTime, endTime, step) {
  const first = Math.ceil(startTime / step) * step;
  const priceAt = (time) => 60_000 + 3_000 * Math.sin(time / step / 17) + 900 * Math.sin(time / step / 5);
  return Array.from({ length: Math.max(0, Math.floor((endTime - first) / step) + 1) }, (_, i) => {
    const time = first + i * step;
    const [open, close] = [priceAt(time), priceAt(time + step)];
    return { time, closeTime: time + step - 1, open, close, high: Math.max(open, close) + 40, low: Math.min(open, close) - 40, volume: 5, trades: 5 };
  }).filter(({ closeTime }) => closeTime < Date.now());
}

async function main() {
  const cleanups = [];
  const { createSchema } = load('test/helpers/pg-schema');
  await createSchema({ after: (fn) => cleanups.push(fn) }, databaseUrl);
  const marketData = load('src/services/market-data.service');
  marketData.PROVIDERS.hyperliquid.fetchCandleHistory = async ({ timeframeMs, startTime, endTime }) => candlesBetween(startTime, endTime, timeframeMs);
  marketData.getCandles = async (_asset, timeframe, { limit = 300, startTime, endTime = Date.now() } = {}) => {
    const step = marketData.TIMEFRAME_TO_MS[timeframe];
    return candlesBetween(startTime ?? endTime - limit * step, endTime, step);
  };
  // Funding inventado: una tasa pequeña por hora, la misma siempre para la misma hora.
  const hyperliquid = load('src/services/marketdata-providers/hyperliquid.provider');
  // Los límites del mercado que piden las estrategias v2: unos decimales fijos.
  hyperliquid.fetchUniverse = async () => [{ name: 'BTC', szDecimals: 5 }, { name: 'ETH', szDecimals: 4 }];
  hyperliquid.fetchFundingPage = async ({ startTime, endTime }) => {
    const HOUR = 3_600_000;
    const rows = [];
    for (let time = Math.ceil(startTime / HOUR) * HOUR; time <= endTime; time += HOUR) rows.push({ time, rate: 0.00001 * Math.sin(time / HOUR / 7) });
    return rows;
  };
  load('src/websocket/hyperliquidWs').connect = () => {};
  await load('src/services/auth.service').createUser({ username: 'prueba', password: 'prueba-local', name: 'Persona de prueba' });

  const api = load('src/app');
  const app = express();
  app.use((req, res, next) => (req.path.startsWith('/api') ? api(req, res, next) : next()));
  app.use(express.static(dist));
  app.use((_req, res) => res.sendFile(path.join(dist, 'index.html')));
  const server = app.listen(port, '127.0.0.1', () => console.log(`[lab-server] http://127.0.0.1:${port}`));
  load('src/websocket/wsServer').createWsServer(server);
  const worker = load('src/services/lab/experiment-worker.service');
  worker.start();

  const stop = async () => {
    await worker.stop();
    server.closeAllConnections();
    for (const cleanup of cleanups) await cleanup();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch((error) => { console.error(error); process.exit(1); });

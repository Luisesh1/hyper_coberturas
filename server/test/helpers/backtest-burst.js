/**
 * Proceso aparte para la ráfaga de backtest-loads.test.js: muchas peticiones a la vez de
 * 20.000 velas por las rutas de verdad y el ejecutor de verdad. Escribe en la última
 * línea lo que midió. `argv[3]`: la ruta; `argv[4]`: 'lab' para la del laboratorio.
 */
const http = require('node:http');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

const REQUESTS = Number(process.env.REQUESTS) || 80;
const USERS = 8;
const MINUTE = 60_000;
const CANDLES = { lab: 4_000, page: 20_000 };

/** El mensaje de error de una respuesta JSON, o el texto tal cual. */
function readMessage(text) {
  try {
    const body = JSON.parse(text);
    return body.errorInfo?.message ?? (typeof body.error === 'string' ? body.error : body.error?.message) ?? text;
  } catch { return text; }
}

async function main(url, kind = 'page') {
  const authService = require('../../src/services/auth.service');
  const indicators = require('../../src/repositories/strategy-indicators.repository');
  const strategies = require('../../src/services/strategies.service');
  const versions = require('../../src/services/lab/strategy-versions.service');
  const { PROVIDERS } = require('../../src/services/market-data.service');
  authService.validateSessionToken = async (token) => ({ userId: Number(token), role: 'user', active: true });
  indicators.listByUser = async () => [];
  const scriptSource = 'module.exports.evaluate = async () => signal.hold();';
  strategies.resolveRuntimeStrategy = async () => ({
    strategy: { name: 'x', assetUniverse: ['SPY-USD'], timeframe: '1m', defaultParams: {}, scriptSource }, mode: 'draft',
  });
  versions.getVersion = async () => ({ id: 1, strategyId: 1, scriptSource, params: {}, indicators: [], contract: 'legacy' });

  let loading = 0;
  let mostLoads = 0;
  let loads = 0;
  // Por trozos, como llegan de la red: crear las velas no debe ser lo que pare el proceso.
  const load = async ({ startTime, endTime }) => {
    loads += 1;
    loading += 1;
    mostLoads = Math.max(mostLoads, loading);
    const candles = [];
    for (let time = Math.ceil(startTime / MINUTE) * MINUTE; time <= endTime; time += MINUTE) {
      candles.push({ time, closeTime: time, open: 100 + Math.random(), high: 102, low: 99, close: 100 + Math.random(), volume: Math.random(), trades: 1 });
      if (candles.length % 500 === 0) await new Promise((resolve) => { setTimeout(resolve, 2); });
    }
    loading -= 1;
    return candles;
  };
  PROVIDERS.yahoo.fetchCandles = load;
  PROVIDERS.yahoo.fetchCandleHistory = load;

  const server = http.createServer(require('../../src/app'));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const from = Date.UTC(2025, 0, 1);
  const send = (i) => new Promise((resolve, reject) => {
    const period = { from: from + (i * MINUTE), to: from + ((i + CANDLES[kind] - 1) * MINUTE) };
    const body = kind === 'lab'
      ? { versionId: 1, config: { asset: 'SPY-USD', timeframe: '1m', datasource: 'yahoo', ...period } }
      : { draftStrategy: {}, datasource: 'yahoo', ...period };
    const userId = kind === 'lab' ? i + 1 : (i % USERS) + 1;
    const req = http.request({ port: server.address().port, method: 'POST', path: `/api${url}`, agent: false, headers: { authorization: `Bearer ${userId}`, 'content-type': 'application/json' } }, (res) => {
      // Solo se guarda el cuerpo de lo que no es 200 ni 429: dice por qué acabó así.
      const keep = res.statusCode !== 200 && res.statusCode !== 429;
      let text = '';
      res.on('data', (chunk) => { if (keep && text.length < 2_000) text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, userId, message: keep ? readMessage(text) : null }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });

  await new Promise((resolve) => { setTimeout(resolve, 300); });
  const mb = () => Math.round(process.memoryUsage().rss / 1e6);
  const beforeMb = mb();
  let peakMb = 0;
  const sampler = setInterval(() => { peakMb = Math.max(peakMb, mb()); }, 10);
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const started = performance.now();
  const statuses = {};
  const served = new Set();
  const others = [];
  for (const { status, userId, message } of await Promise.all(Array.from({ length: REQUESTS }, (_, i) => send(i)))) {
    statuses[status] = (statuses[status] ?? 0) + 1;
    if (status === 200) served.add(userId);
    if (message !== null) others.push({ status, message });
  }
  clearInterval(sampler);
  delay.disable();
  process.stdout.write(`\n${JSON.stringify({
    url, statuses, others, usersServed: served.size, loads, mostLoads, beforeMb, peakMb, stallMs: Math.round(delay.max / 1e6), seconds: Math.round((performance.now() - started) / 100) / 10,
  })}\n`);
  process.exit(0);
}

// `node --test` carga también los ayudantes: sin pedirlo, no hace nada.
if (process.argv[2] === 'run') main(...process.argv.slice(3)).catch((error) => { process.stderr.write(`${error.stack}\n`); process.exit(1); });

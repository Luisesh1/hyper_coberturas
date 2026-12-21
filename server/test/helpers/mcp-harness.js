/**
 * Arnés del servidor MCP para las pruebas: la aplicación entera en un puerto local,
 * Postgres real (TEST_DATABASE_URL) y velas de mentira. Dos personas, Ana (user) y
 * Beto (superuser), cada una con su estrategia 1 y 2 y su versión 1001 y 1002.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const app = require('../../src/app');
const config = require('../../src/config');
const { resolveAgentOauth } = require('../../src/config/agent-oauth');
const experiments = require('../../src/repositories/experiments.repository');
const marketData = require('../../src/services/market-data.service');
const strategyEngine = require('../../src/services/strategy-engine.service');
const worker = require('../../src/services/lab/experiment-worker.service');
const { createSchema } = require('./pg-schema');
const { RESULT } = require('./experiments-lab');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const HOLD = 'module.exports.evaluate = async () => signal.hold();';
const LONG = 'module.exports.evaluate = async () => signal.long();';
const PERIOD = { asset: 'BTC', timeframe: '1h', from: '2025-01-01', to: '2025-01-10' };

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function fakeCandles(step = 3_600_000) {
  const start = Date.UTC(2025, 0, 1);
  return Array.from({ length: 60 }, (_, i) => ({
    time: start + (i * step), closeTime: start + ((i + 1) * step) - 1, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 5, trades: 1,
  }));
}

/** Dos personas, cada una con su estrategia. Ids al azar: los límites por minuto son del proceso. */
async function start(t, { realEngine = false } = {}) {
  const pool = await createSchema(t, DATABASE_URL);
  const base = crypto.randomInt(1_000, 1_000_000_000);
  const [ana, beto] = [base, base + 1];
  await pool.query(`INSERT INTO users(id,username,password_hash,name,role,active,created_at,updated_at)
    VALUES ($1,'ana','x','Ana','user',true,1,1),($2,'beto','x','Beto','superuser',true,1,1)`, [ana, beto]);
  await pool.query(`INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at)
    VALUES (1,$1,'De Ana',$3,1,1),(2,$2,'Secreta de Beto',$3,1,1)`, [ana, beto, HOLD]);
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,content_hash,created_by_user_id,created_at)
    VALUES (1001,1,1,$3,'{"period":14}','h',$1,1),(1002,2,1,$3,'{}','h',$2,1)`, [ana, beto, HOLD]);
  await pool.query("SELECT setval('strategies_id_seq', 100), setval('strategy_versions_id_seq', 2000)");

  // Con la temporalidad pedida: las series extra (data.extra) se comprueban vela a vela.
  t.mock.method(marketData, 'getCandles', async (_asset, timeframe) => fakeCandles(marketData.TIMEFRAME_TO_MS[timeframe] ?? 3_600_000));
  t.mock.method(worker, 'wake', () => {});
  const validate = realEngine ? null : t.mock.method(strategyEngine, 'validateStrategy', async () => ({ signal: { type: 'hold' }, diagnostics: { candles: 60 } }));

  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://localhost:${server.address().port}`;
  const original = { ...config.agentOauth };
  Object.assign(config.agentOauth, resolveAgentOauth({ MCP_PUBLIC_URL: origin }, false));
  t.after(async () => {
    Object.assign(config.agentOauth, original);
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  });

  let nextGrant = base;
  /** Concesión y token directos en la base: el flujo de OAuth tiene sus propias pruebas. */
  const grant = async (userId, scopes, { redirect = 'http://localhost/callback' } = {}) => {
    const token = `hca_${crypto.randomBytes(32).toString('base64url')}`;
    nextGrant += 1;
    await pool.query("INSERT INTO oauth_clients VALUES ('c1','Agente','{http://localhost/callback}',1) ON CONFLICT DO NOTHING");
    await pool.query(`INSERT INTO agent_grants(id,user_id,client_id,client_name,redirect_uri,scopes,resource,created_at)
      VALUES ($1,$2,'c1','Agente',$3,$4,$5,1)`, [nextGrant, userId, redirect, scopes, config.agentOauth.resource]);
    await pool.query("INSERT INTO agent_tokens VALUES ($1,$2,'access',$3,1,$4)", [sha256(token), nextGrant, scopes, Date.now() + 3_600_000]);
    return { token, grantId: nextGrant };
  };
  const connect = async (userId, scopes, options) => {
    const { token, grantId } = await grant(userId, scopes, options);
    const client = new Client({ name: 'prueba', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    t.after(() => client.close());
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.content.length, 1);
      return { isError: result.isError === true, data: JSON.parse(result.content[0].text), meta: result._meta, bytes: Buffer.byteLength(result.content[0].text) };
    };
    const ok = async (name, args) => {
      const result = await call(name, args);
      assert.equal(result.isError, false, JSON.stringify(result.data));
      return result.data;
    };
    const fails = async (name, args) => {
      const result = await call(name, args);
      assert.equal(result.isError, true, JSON.stringify(result.data));
      return result.data.error;
    };
    return { client, call, ok, fails, token, grantId };
  };
  /** Petición sin el cliente oficial. */
  const raw = (body, { token, headers = {}, method = 'POST' } = {}) => fetch(`${origin}/mcp`, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const count = async (table) => (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  return { pool, ana, beto, origin, grant, connect, raw, count, validate };
}

const toolCall = (name, args = {}, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

/** Da por terminada la prueba, como haría el trabajador. */
async function finish(experimentId, metrics = RESULT.metrics) {
  const run = await experiments.claimNextRun({});
  assert.equal(run.experimentId, experimentId);
  await experiments.finishRun(run.id, run.leaseToken, { ...RESULT, metrics, status: 'completed' });
  return run.id;
}

module.exports = { DATABASE_URL, HOLD, LONG, PERIOD, fakeCandles, finish, sha256, start, toolCall };

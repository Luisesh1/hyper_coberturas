/**
 * Bots contra Postgres real con todo lo externo simulado: mercado, exchange y
 * la ejecución del script. `ex` decide qué hace el exchange.
 */
const { createSchema } = require('./pg-schema');
const config = require('../../src/config');
const marketDataService = require('../../src/services/market-data.service');
const strategyEngine = require('../../src/services/strategy-engine.service');
const balanceCacheService = require('../../src/services/balance-cache.service');
const hlRegistry = require('../../src/services/hyperliquid.registry');
const HyperliquidService = require('../../src/services/hyperliquid.service');
const botFills = require('../../src/services/lab/bot-fills.service');
const tradingFactory = require('../../src/services/trading.factory');
const liveGates = require('../../src/services/lab/live-gates');
const { encryptJson } = require('../../src/services/settings.crypto');

const evaluate = (body) => `module.exports.evaluate = async function evaluate(ctx) { ${body} };`;
const SOURCE = evaluate("ctx.indicators.custom('usado', []); return signal.hold();");
const COMPUTE = 'module.exports.compute = (input) => input.map(() => 1);';
const PRICE = 100;

/** Vela cerrada hace un instante: cada evaluación ve una nueva. */
function candles() {
  const closeTime = Date.now() - 5;
  return [{ time: closeTime - 60_000, closeTime, open: PRICE, high: PRICE, low: PRICE, close: PRICE, volume: 1, trades: 1 }];
}

/**
 * `gates: false` (por defecto): los requisitos para operar en real se dan por
 * cumplidos, porque estas pruebas miran el ciclo del bot. Se prueban en
 * live-requests.test.js, con `gates: true`.
 */
async function setupLab(t, databaseUrl, { gates = false } = {}) {
  const pool = await createSchema(t, databaseUrl);
  const key = encryptJson({ privateKey: 'clave-de-prueba' });
  await pool.query(`
    INSERT INTO users(id,username,password_hash,name,created_at,updated_at) VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1);`);
  await pool.query(`INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
    VALUES (1,1,'Alfa','0x${'1'.repeat(40)}',$1,1,1),(2,1,'Beta','0x${'2'.repeat(40)}',$1,1,1),(3,2,'Ajena','0x${'3'.repeat(40)}',$1,1,1)`, [key]);
  await pool.query(`INSERT INTO strategies(id,user_id,name,script_source,default_params_json,created_at,updated_at)
    VALUES (1,1,'Principal',$1,'{"period":14,"fast":3}',1,1),(2,1,'Otra',$2,'{}',1,1),(3,2,'Ajena',$2,'{}',1,1)`,
  [SOURCE, evaluate('return signal.hold();')]);
  await pool.query(`INSERT INTO strategy_indicators(user_id,name,slug,script_source,created_at,updated_at)
    VALUES (1,'U','usado',$1,1,1),(1,'N','no-usado',$1,1,1)`, [COMPUTE]);

  const ex = {
    positions: [], down: false, signal: 'hold', evaluated: [], validated: 0, analyzed: 0, orders: [], closes: [], cached: null,
    open: null, close: null, beforeRead: null, onValidate: null,
    reader: { getUserFillsByTime: async () => [], getOrderStatus: async () => ({ status: 'unknownOid' }) },
  };
  const analyze = strategyEngine.analyzeIndicatorUsage;
  const patches = [
    [config.bots, { liveActivationEnabled: true, parityEnabled: true }],
    ...(gates ? [] : [[liveGates, { checkLiveGates: async () => ({ gates: [], decision: 'real', exemption: null, waiverReason: null }) }]]),
    [marketDataService, { getCandles: async () => candles(), getCachedCandles: () => null }],
    [strategyEngine, {
      analyzeIndicatorUsage: async (source) => { ex.analyzed += 1; return analyze(source); },
      validateStrategy: async (args) => {
        if (args.lane !== 'live') { ex.validated += 1; await ex.onValidate?.(args); return { signal: { type: 'hold' } }; }
        ex.evaluated.push(args);
        return { signal: { type: ex.signal } };
      },
    }],
    [balanceCacheService, {
      getSnapshot: async (_user, accountId) => {
        await ex.beforeRead?.();
        if (ex.down) throw new Error('HL caído');
        return { accountValue: 1000, openOrders: [], positions: ex.positions.filter((p) => (p.accountId ?? 1) === accountId) };
      },
      getCachedSnapshot: () => ex.cached && { accountValue: 1000, openOrders: [], positions: ex.cached },
    }],
    [hlRegistry, { getFillsReader: async () => ex.reader }],
    // Lo que se lee al asignar una wallet a los bots: vacía. Sin esto, la prueba saldría a la API real.
    [HyperliquidService.prototype, {
      getClearinghouseState: async () => ({ assetPositions: [], marginSummary: { totalNtlPos: '0' } }),
      getOpenOrders: async () => [],
    }],
    [tradingFactory, {
      getTradingService: async () => ({
        getMidPrice: async () => PRICE,
        getMarkPrice: async () => ex.mark ?? PRICE,
        getProtectionOrders: async () => [],
        setSLTP: async (args) => { ex.orders.push('sltp'); return ex.sltp ? ex.sltp(args) : { result: { slOid: 1 } }; },
        openPosition: async ({ side, size, cloid }) => {
          ex.orders.push(`open_${side}`);
          if (ex.open) return ex.open({ side, size, cloid });
          ex.positions = [position(side, size)];
          return { filledQty: size, result: { avgPx: PRICE, filledSz: size } };
        },
        closePosition: async (args) => {
          ex.orders.push('close');
          ex.closes.push(args);
          const [open] = ex.positions;
          if (ex.close) return ex.close(open, args);
          const held = Math.abs(Number(open.size));
          const size = Math.min(args.size ?? held, held);
          ex.positions = held - size > 1e-9 ? [position(open.side, held - size, { entryPrice: open.entryPrice })] : [];
          return { action: 'close', closedSide: open.side, closedSize: size, requestedSize: size, positionSize: held, partial: false };
        },
      }),
    }],
  ].map(([target, replacement]) => {
    const original = Object.fromEntries(Object.keys(replacement).map((name) => [name, target[name]]));
    Object.assign(target, replacement);
    return () => Object.assign(target, original);
  });
  botFills.forgetAll();
  t.after(() => { botFills.forgetAll(); patches.reverse().forEach((restore) => restore()); });
  const botRow = async (id) => (await pool.query('SELECT * FROM bot_instances WHERE id = $1', [id])).rows[0];
  return { pool, ex, botRow };
}

function position(side, size, { entryPrice = PRICE, asset = 'BTC', accountId = 1 } = {}) {
  return { asset, side, size: String(side === 'long' ? size : -size), entryPrice: String(entryPrice), accountId };
}

module.exports = { COMPUTE, PRICE, SOURCE, evaluate, position, setupLab };

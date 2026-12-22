const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { ethers } = require('ethers');

const app = require('../src/app');
const config = require('../src/config');
const authService = require('../src/services/auth.service');
const logger = require('../src/services/logger.service');
const abis = require('../src/services/uniswap/abis');
const { createFakeChain } = require('./helpers/uniswap-fake-chain');

// Goldens de POST /api/uniswap/smart-create/funding-plan: el plan de fondeo
// (qué activos usar, qué swaps y wraps hacen falta, cuánto de cada token) que
// el asistente de crear pool muestra y después se firma.
//
// Pasan por la ruta real (validación, auth, guardia de hooks) contra la cadena
// falsa de test/helpers/uniswap-fake-chain: el planner lee saldos, pools y
// cotizaciones de ella. Fijan la respuesta entera para poder reorganizar
// `buildFundingPlan` sin cambiar ni un byte de lo que devuelve.
//
// Regenerar (solo si el cambio del plan es intencionado y revisado):
//   UPDATE_GOLDEN=1 node --test test/smart-pool-creator.funding-plan.golden.test.js

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'smart-create-funding-plan-golden.json');
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === '1';
const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);

const addr = (hex) => ethers.getAddress(hex);
const WALLET = addr('0x00000000000000000000000000000000a11ce000');
const TOKENS = {
  WETH: { address: addr('0x82af49447d8a07e3bd95bd0d56f35241523fbab1'), decimals: 18, usd: 3000 },
  USDC: { address: addr('0xaf88d065e77c8cc2239327c5edb3a432268e5831'), decimals: 6, usd: 1 },
  USDT: { address: addr('0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9'), decimals: 6, usd: 1 },
  ARB: { address: addr('0x912ce59144191c1204e64559fe8253a0e49e6548'), decimals: 18, usd: 0.5 },
  WBTC: { address: addr('0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f'), decimals: 8, usd: 60000 },
  // Importado por la persona, sin precio en el mercado.
  XYZ: { address: addr('0x0000000000000000000000000000000000c0ffee'), decimals: 18, usd: null },
};
const V3_FACTORY = addr('0x1f98431c8ad98523631ae4a59f267346ea31f984');
const V3_QUOTER = addr('0x61ffe014ba17989e743c5f6cb21bf9697530b21e');
const V4_STATE_VIEW = addr('0x76fd297e2d437cd7f76d50f01afe6160f86e9990');
const V4_QUOTER = addr('0x3972c00f7ed4885e145823eb7c655375d275a1c5');

// ETH ~ 3000 USDC en el pool WETH/USDC 0.05 %.
const TICK = -196256;
const SQRT_PRICE_X96 = 4339580607350357073330176n;
const POOLS = [
  { a: 'WETH', b: 'USDC', fee: 500, address: addr('0xc6962004f452be9203591991d15f6b388e09e8d0') },
  { a: 'ARB', b: 'WETH', fee: 3000, address: addr('0x92c63d0e701caae670c9415d91c474f686298f00') },
];
const MARKET_PRICES = { ETH: '3000', WETH: '3000', ARB: '0.5' };

const symbolByAddress = new Map(Object.entries(TOKENS).map(([symbol, t]) => [t.address.toLowerCase(), symbol]));
const symbolOf = (address) => (ethers.getAddress(address) === ethers.ZeroAddress ? 'WETH' : symbolByAddress.get(address.toLowerCase()));

/** Cotización determinista: el valor en USD de lo que entra, menos el fee. */
function quoteOut(tokenIn, tokenOut, amountIn, fee) {
  const from = TOKENS[symbolOf(tokenIn)];
  const to = TOKENS[symbolOf(tokenOut)];
  const scale = 10n ** 12n;
  const rate = BigInt(Math.round((from.usd / to.usd) * 1e12));
  const afterFee = (BigInt(amountIn) * (1_000_000n - BigInt(fee))) / 1_000_000n;
  return (afterFee * rate * 10n ** BigInt(to.decimals)) / (scale * 10n ** BigInt(from.decimals));
}

function findPool(tokenA, tokenB, fee) {
  const a = symbolOf(tokenA);
  const b = symbolOf(tokenB);
  return POOLS.find((p) => Number(p.fee) === Number(fee) && ((p.a === a && p.b === b) || (p.a === b && p.b === a)));
}

function buildChain(balances) {
  const chain = createFakeChain({ prices: MARKET_PRICES });
  for (const [symbol, token] of Object.entries(TOKENS)) {
    chain.define(token.address, abis.ERC20_ABI, {
      symbol: () => [symbol],
      decimals: () => [BigInt(token.decimals)],
      balanceOf: () => [balances[symbol] ?? 0n],
      allowance: () => [0n],
    });
  }
  chain.setNativeBalance(WALLET, balances.ETH ?? 0n);
  chain.define(V3_FACTORY, abis.V3_FACTORY_ABI, {
    getPool: (a, b, fee) => [findPool(a, b, fee)?.address ?? ethers.ZeroAddress],
  });
  for (const pool of POOLS) {
    const [token0, token1] = [TOKENS[pool.a].address, TOKENS[pool.b].address]
      .sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : 1));
    chain.define(pool.address, abis.V3_POOL_ABI, {
      slot0: () => [SQRT_PRICE_X96, BigInt(TICK), 0n, 1n, 1n, 0n, true],
      tickSpacing: () => [pool.fee === 500 ? 10n : 60n],
      liquidity: () => [10n ** 21n],
      token0: () => [token0],
      token1: () => [token1],
    });
  }
  chain.define(V3_QUOTER, abis.V3_QUOTER_V2_ABI, {
    quoteExactInputSingle: ({ tokenIn, tokenOut, amountIn, fee }) => {
      if (!findPool(tokenIn, tokenOut, fee)) throw new Error('sin pool');
      return [quoteOut(tokenIn, tokenOut, amountIn, fee), SQRT_PRICE_X96, 1n, 100_000n];
    },
  });
  chain.define(V4_STATE_VIEW, abis.V4_STATE_VIEW_ABI, {
    getSlot0: () => [SQRT_PRICE_X96, BigInt(TICK), 0n, 500n],
    getLiquidity: () => [10n ** 21n],
  });
  chain.define(V4_QUOTER, abis.V4_QUOTER_ABI, {
    quoteExactInputSingle: ({ poolKey, zeroForOne, exactAmount }) => {
      const [tokenIn, tokenOut] = zeroForOne ? [poolKey.currency0, poolKey.currency1] : [poolKey.currency1, poolKey.currency0];
      return [quoteOut(tokenIn, tokenOut, exactAmount, poolKey.fee), 120_000n];
    },
  });
  return chain;
}

const ETH_1 = 10n ** 18n;
const BASE = {
  network: 'arbitrum',
  version: 'v3',
  walletAddress: WALLET,
  token0Address: TOKENS.WETH.address,
  token1Address: TOKENS.USDC.address,
  fee: 500,
  rangeLowerPrice: 2800,
  rangeUpperPrice: 3400,
};
const assetId = (symbol) => TOKENS[symbol].address.toLowerCase();

const CASES = {
  'v3 50/50 con WETH y USDC suficientes': {
    balances: { WETH: ETH_1, USDC: 3_000_000_000n, ETH: ETH_1 / 10n },
    body: { ...BASE, totalUsdTarget: 2000, targetWeightToken0Pct: 50 },
  },
  'v3 70/30 solo con USDC: swap a WETH': {
    balances: { USDC: 5_000_000_000n, ETH: ETH_1 / 100n },
    body: { ...BASE, totalUsdTarget: 2000, targetWeightToken0Pct: 70 },
  },
  'v3 con ETH nativo: wrap y swap': {
    balances: { USDC: 200_000_000n, ETH: 2n * ETH_1 },
    body: { ...BASE, totalUsdTarget: 2500, targetWeightToken0Pct: 50 },
  },
  'v3 ARB por WETH: ruta de dos saltos': {
    balances: { ARB: 6000n * ETH_1, ETH: ETH_1 / 100n },
    body: { ...BASE, totalUsdTarget: 2000, targetWeightToken0Pct: 50 },
  },
  'v3 selección explícita: solo WETH, con importe': {
    balances: { WETH: 2n * ETH_1, USDC: 3_000_000_000n, ETH: ETH_1 / 10n },
    body: {
      ...BASE,
      totalUsdTarget: 1500,
      targetWeightToken0Pct: 50,
      fundingSelections: [
        { assetId: assetId('WETH'), amount: '0.6', enabled: true },
        { assetId: assetId('USDC'), enabled: false },
      ],
    },
  },
  'v3 slippage máximo explícito': {
    balances: { USDC: 5_000_000_000n, ETH: ETH_1 / 100n },
    body: { ...BASE, totalUsdTarget: 2000, targetWeightToken0Pct: 30, maxSlippageBps: 25 },
  },
  'v3 un token importado sin precio no se puede usar': {
    balances: { WETH: ETH_1, USDC: 3_000_000_000n, XYZ: 1000n * ETH_1, ETH: ETH_1 / 10n },
    body: {
      ...BASE,
      totalUsdTarget: 2000,
      targetWeightToken0Pct: 50,
      importTokenAddresses: [TOKENS.XYZ.address],
      fundingSelections: [
        { assetId: assetId('WETH'), amount: '0.2', enabled: true },
        { assetId: assetId('USDC'), amount: '600', enabled: true },
        { assetId: assetId('XYZ'), amount: '1000', enabled: true },
      ],
    },
  },
  'v3 fondos insuficientes': {
    balances: { WETH: ETH_1 / 10n, USDC: 100_000_000n },
    body: { ...BASE, totalUsdTarget: 5000, targetWeightToken0Pct: 50 },
  },
  'v3 wallet vacía': {
    balances: {},
    body: { ...BASE, totalUsdTarget: 1000, targetWeightToken0Pct: 50 },
  },
  'v3 USDT sin ruta a ninguno de los lados': {
    balances: { USDT: 3_000_000_000n },
    body: {
      ...BASE, token0Address: TOKENS.ARB.address, token1Address: TOKENS.WETH.address, fee: 3000,
      totalUsdTarget: 1000, targetWeightToken0Pct: 50, rangeLowerPrice: 0.0001, rangeUpperPrice: 0.0003,
    },
  },
  'v4 ETH nativo/USDC con USDC y ETH': {
    balances: { USDC: 1_500_000_000n, ETH: ETH_1 },
    body: {
      ...BASE, version: 'v4', token0Address: ethers.ZeroAddress, totalUsdTarget: 2000, targetWeightToken0Pct: 50,
      tickSpacing: 10, hooks: ethers.ZeroAddress,
    },
  },
};

// Las respuestas de error llevan un requestId aleatorio y, fuera de
// producción, el stack (rutas y números de línea): no son parte del plan.
const VOLATILE_KEYS = new Set(['requestId', 'stack']);
function withoutVolatileFields(value) {
  if (Array.isArray(value)) return value.map(withoutVolatileFields);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [
      k,
      VOLATILE_KEYS.has(k) && v != null ? `<${k}>` : withoutVolatileFields(v),
    ]));
  }
  return value;
}

async function postFundingPlan(body) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { address, port } = server.address();
  try {
    const token = jwt.sign({ userId: 1, username: 'tester', role: 'user' }, config.jwt.secret);
    const res = await fetch(`http://${address}:${port}/api/uniswap/smart-create/funding-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: withoutVolatileFields(await res.json()) };
  } finally {
    server.close();
  }
}

test.mock.method(Date, 'now', () => NOW_MS);
test.mock.method(authService, 'validateSessionToken', async () => ({
  id: 1, userId: 1, username: 'tester', name: 'Tester', role: 'user', active: true, createdAt: 1710000000000, updatedAt: 1710000000000,
}));

async function run(name) {
  const { balances, body } = CASES[name];
  const chain = buildChain(balances);
  const uninstall = chain.install();
  // El aviso que deja cada rechazo (código y diagnóstico): lo leen las alertas.
  const rejections = [];
  const warn = test.mock.method(logger, 'warn', (message, meta) => {
    if (message === 'smart_pool_creator_funding_plan_rejected') rejections.push(meta);
  });
  try {
    const response = await postFundingPlan(body);
    // Lecturas sin declarar que el planner se tragó: forman parte del escenario.
    return { ...response, undeclaredReads: [...new Set(chain.misses)].sort(), rejectionLog: rejections };
  } finally {
    warn.mock.restore();
    uninstall();
  }
}

if (UPDATE_GOLDEN) {
  test('regenera el fixture golden del plan de fondeo', async () => {
    const fixture = {};
    for (const name of Object.keys(CASES)) fixture[name] = await run(name);
    fs.mkdirSync(path.dirname(FIXTURE_PATH), { recursive: true });
    fs.writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
  });
} else {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  test('el fixture tiene exactamente los casos de este archivo', () => {
    assert.deepEqual(Object.keys(fixture).sort(), Object.keys(CASES).sort());
  });
  for (const name of Object.keys(CASES)) {
    test(`golden: ${name}`, async () => {
      const response = await run(name);
      assert.ok(response.json?.data || response.json?.error, 'la ruta debe devolver un plan o un error');
      assert.deepEqual(response, fixture[name]);
      // Mismo orden de campos: la respuesta serializada es idéntica byte a byte.
      assert.equal(JSON.stringify(response), JSON.stringify(fixture[name]));
    });
  }
}

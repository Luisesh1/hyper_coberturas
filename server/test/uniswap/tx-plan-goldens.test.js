const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');

const { createFakeChain } = require('../helpers/uniswap-fake-chain');
const abis = require('../../src/services/uniswap/abis');
const { V4_ACTIONS, computeV4PoolId } = require('../../src/services/uniswap-v4-helpers.service');
const prepareV3 = require('../../src/services/uniswap/actions/prepare-v3');
const prepareV4 = require('../../src/services/uniswap/actions/prepare-v4');

// Goldens de los planes de transacciones Uniswap v3/v4 que firma la wallet.
//
// Cada caso llama a la acción `prepare*` exportada con un payload como el que
// manda la ruta y compara el plan entero (calldata incluida) con el fixture,
// más una vista decodificada de lo que se firma para que una diferencia se
// lea sin descifrar hex. La cadena es falsa (test/helpers/uniswap-fake-chain):
// los cargadores de contexto reales leen de ella. El reloj está fijo porque
// cada tx lleva un deadline.
//
// Regenerar (solo si el cambio del plan es intencionado y revisado):
//   UPDATE_GOLDEN=1 node --test test/uniswap/tx-plan-goldens.test.js

const FIXTURE_PATH = path.join(__dirname, '..', 'fixtures', 'uniswap-tx-plan-golden.json');
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === '1';
const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);

// --- Escenario en cadena -------------------------------------------------

const NETWORK = 'arbitrum';
const WALLET = ethers.getAddress('0x00000000000000000000000000000000a11ce000');
const WETH = ethers.getAddress('0x82af49447d8a07e3bd95bd0d56f35241523fbab1');
const USDC = ethers.getAddress('0xaf88d065e77c8cc2239327c5edb3a432268e5831');
const NATIVE = ethers.ZeroAddress;
const V3_FACTORY = ethers.getAddress('0x1f98431c8ad98523631ae4a59f267346ea31f984');
const V3_POSITION_MANAGER = ethers.getAddress('0xc36442b4a4522e871399cd717abdd847ab11fe88');
const V3_QUOTER = ethers.getAddress('0x61ffe014ba17989e743c5f6cb21bf9697530b21e');
const V3_POOL = ethers.getAddress('0xc6962004f452be9203591991d15f6b388e09e8d0');
const V4_POSITION_MANAGER = ethers.getAddress('0xd88f38f930b7952f2db2432cb002e7abbf3dd869');
const V4_STATE_VIEW = ethers.getAddress('0x76fd297e2d437cd7f76d50f01afe6160f86e9990');

// ETH ~ 3000 USDC: tick -196256 y su sqrtPriceX96.
const TICK = -196256;
const SQRT_PRICE_X96 = 4339580607350357073330176n;
const FEE = 500;
const TICK_SPACING = 10;
const TICK_LOWER = -197000;
const TICK_UPPER = -195500;

const V3_TOKEN_ID = '424242';
const V3_LIQUIDITY = 1_500_000_000_000_000n;
const V3_OWED0 = 2_000_000_000_000_000n; // 0.002 WETH en fees
const V3_OWED1 = 5_000_000n; // 5 USDC en fees

const V4_TOKEN_ID = '77001';
const V4_LIQUIDITY = 1_200_000_000_000_000n;
const V4_POOL_KEY = { currency0: NATIVE, currency1: USDC, fee: FEE, tickSpacing: TICK_SPACING, hooks: ethers.ZeroAddress };
const V4_POOL_ID = computeV4PoolId(V4_POOL_KEY);
const Q128 = 1n << 128n;
// Crecimiento de fees que deja 0.001 ETH y 3 USDC sin cobrar.
const V4_FEE_GROWTH0 = (1_000_000_000_000_000n * Q128) / V4_LIQUIDITY;
const V4_FEE_GROWTH1 = (3_000_000n * Q128) / V4_LIQUIDITY;

function int24(value) {
  return BigInt.asUintN(24, BigInt(value));
}

// PositionInfo empaquetado: poolId(200) | tickUpper(24) | tickLower(24) | subscriber(8).
const V4_POSITION_INFO = ((BigInt(V4_POOL_ID) >> 56n) << 56n) | (int24(TICK_UPPER) << 32n) | (int24(TICK_LOWER) << 8n);

/** Cotización determinista del quoter: precio spot menos el fee del pool. */
function quoteOut({ tokenIn, amountIn, fee }) {
  const afterFee = (amountIn * (1_000_000n - BigInt(fee))) / 1_000_000n;
  const priceX192 = SQRT_PRICE_X96 * SQRT_PRICE_X96;
  return tokenIn.toLowerCase() === WETH.toLowerCase()
    ? (afterFee * priceX192) >> 192n
    : (afterFee << 192n) / priceX192;
}

function buildChain() {
  const chain = createFakeChain({ gasPrice: 10_000_000n, nativeUsdPrice: 3000 });
  chain.define(WETH, abis.ERC20_ABI, { symbol: () => ['WETH'], decimals: () => [18n] });
  chain.define(USDC, abis.ERC20_ABI, { symbol: () => ['USDC'], decimals: () => [6n] });

  chain.define(V3_POSITION_MANAGER, abis.V3_POSITION_MANAGER_ABI, {
    ownerOf: () => [WALLET],
    positions: () => [0n, ethers.ZeroAddress, WETH, USDC, BigInt(FEE), BigInt(TICK_LOWER), BigInt(TICK_UPPER),
      V3_LIQUIDITY, 0n, 0n, V3_OWED0, V3_OWED1],
  });
  chain.define(V3_FACTORY, abis.V3_FACTORY_ABI, { getPool: () => [V3_POOL] });
  chain.define(V3_POOL, abis.V3_POOL_ABI, {
    slot0: () => [SQRT_PRICE_X96, BigInt(TICK), 0n, 1n, 1n, 0n, true],
    tickSpacing: () => [BigInt(TICK_SPACING)],
  });
  chain.define(V3_QUOTER, abis.V3_QUOTER_V2_ABI, {
    quoteExactInputSingle: (params) => [quoteOut(params), SQRT_PRICE_X96, 1n, 100_000n],
  });

  chain.define(V4_POSITION_MANAGER, abis.V4_POSITION_MANAGER_ABI, {
    ownerOf: () => [WALLET],
    getPoolAndPositionInfo: () => [[NATIVE, USDC, BigInt(FEE), BigInt(TICK_SPACING), ethers.ZeroAddress], V4_POSITION_INFO],
    getPositionLiquidity: () => [V4_LIQUIDITY],
  });
  chain.define(V4_STATE_VIEW, abis.V4_STATE_VIEW_ABI, {
    getSlot0: () => [SQRT_PRICE_X96, BigInt(TICK), 0n, BigInt(FEE)],
    getLiquidity: () => [50n * V4_LIQUIDITY],
    getPositionInfo: () => [V4_LIQUIDITY, 0n, 0n],
    getFeeGrowthInside: () => [V4_FEE_GROWTH0, V4_FEE_GROWTH1],
  });
  return chain;
}

// --- Casos -----------------------------------------------------------------

const SLIPPAGE_BPS = 100; // 1 %, lo que la persona elige en el modal
const V3_BASE = { network: NETWORK, walletAddress: WALLET, positionIdentifier: V3_TOKEN_ID, slippageBps: SLIPPAGE_BPS };
const V4_BASE = { network: NETWORK, walletAddress: WALLET, positionIdentifier: V4_TOKEN_ID, slippageBps: SLIPPAGE_BPS };

const CASES = {
  'v3 decrease-liquidity 50%': () => prepareV3.prepareDecreaseLiquidity({ ...V3_BASE, liquidityPercent: 50 }),
  'v3 close-keep-assets': () => prepareV3.prepareCloseKeepAssets({ ...V3_BASE }),
  'v3 modify-range 2800-3400': () => prepareV3.prepareModifyRange({ ...V3_BASE, rangeLowerPrice: 2800, rangeUpperPrice: 3400 }),
  'v4 decrease-liquidity 50%': () => prepareV4.prepareDecreaseLiquidityV4({ ...V4_BASE, liquidityPercent: 50 }),
  'v4 close-keep-assets': () => prepareV4.prepareCloseKeepAssetsV4({ ...V4_BASE }),
};

// --- Vista decodificada de lo que se firma -----------------------------------

const IFACES = [
  new ethers.Interface(abis.V3_POSITION_MANAGER_ABI),
  new ethers.Interface(abis.V3_SWAP_ROUTER_ABI),
  new ethers.Interface(abis.ERC20_ABI),
  new ethers.Interface(abis.WRAPPED_NATIVE_ABI),
  new ethers.Interface(abis.V4_POSITION_MANAGER_ABI),
];
const V4_ACTION_NAMES = Object.fromEntries(Object.entries(V4_ACTIONS).map(([name, code]) => [code, name]));
const coder = ethers.AbiCoder.defaultAbiCoder();

function plain(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof ethers.Result) {
    // Con nombres (structs de ABI) como objeto; sin ellos, como array.
    let obj;
    try {
      obj = value.toObject(true);
    } catch {
      obj = null;
    }
    return obj && Object.keys(obj).length === value.length ? plain(obj) : value.toArray(true).map(plain);
  }
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

function decodeV4Params(action, data) {
  if (action === 'DECREASE_LIQUIDITY' || action === 'INCREASE_LIQUIDITY') {
    const [tokenId, liquidity, amount0, amount1, hookData] = coder.decode(['uint256', 'uint256', 'uint128', 'uint128', 'bytes'], data);
    const limit = action === 'DECREASE_LIQUIDITY' ? 'Min' : 'Max';
    return plain({ tokenId, liquidity, [`amount0${limit}`]: amount0, [`amount1${limit}`]: amount1, hookData });
  }
  if (action === 'CLOSE_CURRENCY') return { currency: coder.decode(['address'], data)[0] };
  return { raw: data };
}

function decodeCall(data, value) {
  for (const iface of IFACES) {
    const parsed = iface.parseTransaction({ data, value });
    if (!parsed) continue;
    if (parsed.name === 'multicall') {
      return { fn: 'multicall', calls: parsed.args[0].map((sub) => decodeCall(sub, 0n)) };
    }
    if (parsed.name === 'modifyLiquidities') {
      const [actionsHex, params] = coder.decode(['bytes', 'bytes[]'], parsed.args[0]);
      const actions = Array.from(ethers.getBytes(actionsHex), (code) => V4_ACTION_NAMES[code] || `0x${code.toString(16)}`);
      return {
        fn: 'modifyLiquidities',
        deadline: parsed.args[1].toString(),
        actions: actions.map((action, i) => ({ action, params: decodeV4Params(action, params[i]) })),
      };
    }
    return { fn: parsed.name, args: plain(parsed.args) };
  }
  return { fn: 'unknown', data };
}

function snapshot(plan) {
  return JSON.parse(JSON.stringify({
    plan: plain(plan),
    signed: plan.txPlan.map((tx) => ({ to: tx.to, value: tx.value, kind: tx.kind, call: decodeCall(tx.data, BigInt(tx.value || 0)) })),
  }));
}

// --- Ejecución ---------------------------------------------------------------

test.mock.method(Date, 'now', () => NOW_MS);
const chain = buildChain();
const uninstall = chain.install();
test.after(uninstall);

const results = new Map();
async function run(name) {
  if (!results.has(name)) results.set(name, await CASES[name]());
  return results.get(name);
}

if (UPDATE_GOLDEN) {
  test('regenera el fixture golden de los planes Uniswap', async () => {
    const fixture = {};
    for (const name of Object.keys(CASES)) fixture[name] = snapshot(await run(name));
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
      const plan = await run(name);
      assert.ok(plan && Array.isArray(plan.txPlan) && plan.txPlan.length > 0, 'la acción debe devolver un plan con transacciones');
      assert.deepEqual(snapshot(plan), fixture[name]);
    });
  }
}

// --- Mínimos según el slippage ---------------------------------------------
//
// La auditoría encontró que el decrease v3, el mint del modify-range v3 y todo
// decrease v4 se firmaban con mínimos CERO, ignorando el slippage elegido.
// El mint del redespliegue v3 se prepara aparte, en la fase 2 (redeploy.service).
// Regla correcta para un decrease (la del SDK de Uniswap): la tx revierte si y
// solo si el precio del pool sale de ±s alrededor del precio con el que se
// construyó. Cada mínimo es lo que llegaría de ese token en el borde de la
// banda que menos le da: token0 en P·(1+s), token1 en P·(1−s). No es "lo esperado menos s": en
// liquidez concentrada el reparto entre tokens se mueve mucho más que el precio.
//
// Aquí se recalcula en coma flotante, aparte de la aritmética exacta del
// builder (src/services/uniswap/liquidity-amounts.js), y se compara con margen.
// Solo cuenta el principal: el escenario tiene fees pendientes (tokensOwed en
// v3, fees sin cobrar en v4) y no deben entrar en los mínimos.

const FLOAT_TOLERANCE = 1e-9; // relativo; la aritmética exacta y la float coinciden mucho más

const sqrtAtTick = (tick) => Math.sqrt(1.0001 ** tick);
const CURRENT_SQRT = Number(SQRT_PRICE_X96) / 2 ** 96;
const s = SLIPPAGE_BPS / 10_000;
const BAND = { lower: CURRENT_SQRT * Math.sqrt(1 - s), upper: CURRENT_SQRT * Math.sqrt(1 + s) };

/** Importes de `liquidity` en [tickLower, tickUpper] al sqrtPrice `sqrtP` (float, unidades brutas). */
function amountsAt(sqrtP, liquidity, tickLower = TICK_LOWER, tickUpper = TICK_UPPER) {
  const lower = sqrtAtTick(tickLower);
  const upper = sqrtAtTick(tickUpper);
  const p = Math.min(Math.max(sqrtP, lower), upper);
  return { amount0: liquidity * (1 / p - 1 / upper), amount1: liquidity * (p - lower) };
}

/** Lo que cada mínimo debe valer al retirar `liquidity`: token0 en el borde alto, token1 en el bajo. */
function decreaseBand(liquidity) {
  const l = Number(liquidity);
  return { amount0: amountsAt(BAND.upper, l).amount0, amount1: amountsAt(BAND.lower, l).amount1, expected: amountsAt(CURRENT_SQRT, l) };
}

function assertBandMinimum(label, min, band, ceiling) {
  const minimum = BigInt(min);
  assert.ok(band > 0, `${label}: el escenario debe esperar importe`);
  assert.ok(minimum > 0n, `${label}: el mínimo es 0; con ${SLIPPAGE_BPS} bps debería ser ~${Math.floor(band)}`);
  assert.ok(minimum <= BigInt(Math.ceil(ceiling)), `${label}: el mínimo ${minimum} supera lo esperado ${ceiling}`);
  assert.ok(
    Math.abs(Number(minimum) - band) <= Math.max(2, band * FLOAT_TOLERANCE),
    `${label}: el mínimo ${minimum} no es el importe en el borde de la banda (${band})`,
  );
}

function signedOf(plan) {
  return snapshot(plan).signed;
}

function assertDecreaseMinimums(label, params, liquidity) {
  const band = decreaseBand(liquidity);
  assertBandMinimum(`${label} amount0Min`, params.amount0Min, band.amount0, band.expected.amount0);
  assertBandMinimum(`${label} amount1Min`, params.amount1Min, band.amount1, band.expected.amount1);
}

test('v3 decrease: los mínimos son los importes en los bordes de la banda ±slippage', async () => {
  const [tx] = signedOf(await run('v3 decrease-liquidity 50%'));
  assertDecreaseMinimums('decrease', tx.call.calls.find((c) => c.fn === 'decreaseLiquidity').args.params, V3_LIQUIDITY / 2n);
});

test('v3 close-keep-assets: los mínimos del decrease salen de la banda y no cuentan las fees', async () => {
  const [tx] = signedOf(await run('v3 close-keep-assets'));
  assertDecreaseMinimums('decrease', tx.call.calls.find((c) => c.fn === 'decreaseLiquidity').args.params, V3_LIQUIDITY);
});

test('v3 modify-range: fase 1 (retiro con la banda y swap), sin mint; deja el rango para la fase 2', async () => {
  const plan = await run('v3 modify-range 2800-3400');
  const signed = signedOf(plan);
  assertDecreaseMinimums('decrease', signed[0].call.calls.find((c) => c.fn === 'decreaseLiquidity').args.params, V3_LIQUIDITY);
  // El mint ya no va en este plan: se prepara cuando el retiro y el swap se
  // minaron, con el precio de ese momento (redeploy.service, fase 2).
  assert.equal(signed.some((tx) => tx.call?.fn === 'mint'), false);
  assert.deepEqual(plan.txPlan.map((tx) => tx.kind), ['decrease_liquidity', 'approval', 'swap']);
  const { redeploy, newRange } = plan.quoteSummary;
  assert.deepEqual(redeploy, { phase: 1, phases: 2, tickLower: newRange.tickLower, tickUpper: newRange.tickUpper, slippageBps: SLIPPAGE_BPS });
});

for (const [name, liquidity] of [['v4 decrease-liquidity 50%', V4_LIQUIDITY / 2n], ['v4 close-keep-assets', V4_LIQUIDITY]]) {
  test(`${name}: los mínimos del DECREASE_LIQUIDITY salen de la banda y no cuentan las fees`, async () => {
    const [tx] = signedOf(await run(name));
    assertDecreaseMinimums('DECREASE_LIQUIDITY', tx.call.actions.find((a) => a.action === 'DECREASE_LIQUIDITY').params, liquidity);
  });
}

// --- v4 con hooks: qué hace el decrease según los bits del hook --------------
//
// Solo AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA (bit 0) cambia lo que el
// PositionManager compara con los mínimos: el hook se queda parte del delta
// del que retira. Esas posiciones ya se rechazan al cargar el contexto
// (loadV4PositionContext, desde ea5b09e, también en main), antes de construir
// ninguna tx, así que nunca llegan a firmarse con mínimos. BEFORE_REMOVE_LIQUIDITY
// o AFTER_REMOVE_LIQUIDITY sin el bit de delta no tocan ese delta: el importe
// sale del precio del pool, y la banda es justo la protección correcta.

function withV4Hooks(hooks, fn) {
  const poolKey = { ...V4_POOL_KEY, hooks };
  const positionInfo = ((BigInt(computeV4PoolId(poolKey)) >> 56n) << 56n) | (int24(TICK_UPPER) << 32n) | (int24(TICK_LOWER) << 8n);
  chain.define(V4_POSITION_MANAGER, abis.V4_POSITION_MANAGER_ABI, {
    ownerOf: () => [WALLET],
    getPoolAndPositionInfo: () => [[NATIVE, USDC, BigInt(FEE), BigInt(TICK_SPACING), hooks], positionInfo],
    getPositionLiquidity: () => [V4_LIQUIDITY],
  });
  return Promise.resolve().then(fn).finally(() => {
    chain.define(V4_POSITION_MANAGER, abis.V4_POSITION_MANAGER_ABI, {
      ownerOf: () => [WALLET],
      getPoolAndPositionInfo: () => [[NATIVE, USDC, BigInt(FEE), BigInt(TICK_SPACING), ethers.ZeroAddress], V4_POSITION_INFO],
      getPositionLiquidity: () => [V4_LIQUIDITY],
    });
  });
}

// Bits bajos 0x101: AFTER_REMOVE_LIQUIDITY | AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA.
const HOOK_REMOVE_RETURNS_DELTA = ethers.getAddress('0x1111111111111111111111111111111111110101');
// Bits bajos 0x300: BEFORE_REMOVE_LIQUIDITY | AFTER_REMOVE_LIQUIDITY, sin delta.
const HOOK_REMOVE_NO_DELTA = ethers.getAddress('0x2222222222222222222222222222222222220300');

test('v4 con hook que devuelve delta al retirar: se rechaza al cargar, antes de construir txs (como en main)', async () => {
  await withV4Hooks(HOOK_REMOVE_RETURNS_DELTA, async () => {
    for (const prepare of [
      () => prepareV4.prepareDecreaseLiquidityV4({ ...V4_BASE, liquidityPercent: 50 }),
      () => prepareV4.prepareCloseKeepAssetsV4({ ...V4_BASE }),
    ]) {
      await assert.rejects(prepare, /hook que modifica importes de liquidez/);
    }
  });
});

test('v4 con hook de retiro sin delta: el decrease conserva los mínimos de la banda', async () => {
  await withV4Hooks(HOOK_REMOVE_NO_DELTA, async () => {
    const [tx] = signedOf(await prepareV4.prepareCloseKeepAssetsV4({ ...V4_BASE }));
    assertDecreaseMinimums('DECREASE_LIQUIDITY', tx.call.actions.find((a) => a.action === 'DECREASE_LIQUIDITY').params, V4_LIQUIDITY);
  });
});

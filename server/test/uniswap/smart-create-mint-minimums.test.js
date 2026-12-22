const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const { createFakeChain } = require('../helpers/uniswap-fake-chain');
const abis = require('../../src/services/uniswap/abis');
const prepareV3 = require('../../src/services/uniswap/actions/prepare-v3');
const { mintMinimums } = require('../../src/services/uniswap/liquidity-amounts');

// El mint v3 de crear pool inteligente firmaba 0/0 de mínimos: cualquiera que
// moviera el precio entre la firma y el bloque decidía cuánto entraba. Ahora
// lleva los de la banda ±maxSlippageBps (la regla de I1/I2), centrada donde
// estará el precio al minar: el slot0 si ningún swap propio pasa por ese pool,
// o el precio tras los swaps propios. Cada swap se cotiza (QuoterV2) contra el
// estado previo; dentro de un mismo tramo de liquidez el movimiento es lineal
// en √P (entra token1) o en 1/√P (entra token0), así que se suman.

const addr = (hex) => ethers.getAddress(hex);
const WALLET = addr('0x00000000000000000000000000000000a11ce000');
const WETH = { address: addr('0x82af49447d8a07e3bd95bd0d56f35241523fbab1'), decimals: 18, usd: 3000 };
const USDC = { address: addr('0xaf88d065e77c8cc2239327c5edb3a432268e5831'), decimals: 6, usd: 1 };
const V3_FACTORY = addr('0x1f98431c8ad98523631ae4a59f267346ea31f984');
const V3_QUOTER = addr('0x61ffe014ba17989e743c5f6cb21bf9697530b21e');
const TARGET_POOL = addr('0xc6962004f452be9203591991d15f6b388e09e8d0');
const TICK = -196256;
const SQRT_PRICE_X96 = 4339580607350357073330176n;
// El swap propio USDC -> WETH sube el precio del pool (WETH es token0).
const SQRT_AFTER_SWAP = (SQRT_PRICE_X96 * 1004n) / 1000n;
const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);
const mintIface = new ethers.Interface(abis.V3_POSITION_MANAGER_ABI);

function quoteOut(tokenIn, amountIn, fee) {
  const [from, to] = tokenIn.toLowerCase() === WETH.address.toLowerCase() ? [WETH, USDC] : [USDC, WETH];
  const rate = BigInt(Math.round((from.usd / to.usd) * 1e12));
  const afterFee = (BigInt(amountIn) * (1_000_000n - BigInt(fee))) / 1_000_000n;
  return (afterFee * rate * 10n ** BigInt(to.decimals)) / (10n ** 12n * 10n ** BigInt(from.decimals));
}

function buildChain(balances) {
  const chain = createFakeChain({ prices: { ETH: '3000', WETH: '3000' } });
  for (const [symbol, token] of [['WETH', WETH], ['USDC', USDC]]) {
    chain.define(token.address, abis.ERC20_ABI, {
      symbol: () => [symbol],
      decimals: () => [BigInt(token.decimals)],
      balanceOf: () => [balances[symbol] ?? 0n],
      allowance: () => [0n],
    });
  }
  chain.setNativeBalance(WALLET, balances.ETH ?? 0n);
  chain.define(V3_FACTORY, abis.V3_FACTORY_ABI, {
    getPool: (_a, _b, fee) => [Number(fee) === 500 ? TARGET_POOL : ethers.ZeroAddress],
  });
  chain.define(TARGET_POOL, abis.V3_POOL_ABI, {
    slot0: () => [SQRT_PRICE_X96, BigInt(TICK), 0n, 1n, 1n, 0n, true],
    tickSpacing: () => [10n],
    liquidity: () => [10n ** 21n],
    token0: () => [WETH.address],
    token1: () => [USDC.address],
  });
  chain.define(V3_QUOTER, abis.V3_QUOTER_V2_ABI, {
    quoteExactInputSingle: ({ tokenIn, amountIn, fee }) => {
      if (Number(fee) !== 500) throw new Error('sin pool');
      return [quoteOut(tokenIn, amountIn, fee), SQRT_AFTER_SWAP, 1n, 100_000n];
    },
  });
  return chain;
}

const BASE = {
  network: 'arbitrum',
  version: 'v3',
  walletAddress: WALLET,
  token0Address: WETH.address,
  token1Address: USDC.address,
  fee: 500,
  rangeLowerPrice: 2800,
  rangeUpperPrice: 3400,
  maxSlippageBps: 50,
};

async function prepare(balances, body) {
  const chain = buildChain(balances);
  const uninstall = chain.install();
  try {
    return await prepareV3.prepareCreatePosition({ ...BASE, ...body });
  } finally {
    uninstall();
  }
}

function decodedMint(plan) {
  const mint = plan.txPlan.find((tx) => tx.kind === 'mint_position');
  return mintIface.decodeFunctionData('mint', mint.data)[0];
}

function expectedAt(sqrtPriceX96, params) {
  return mintMinimums({
    sqrtPriceX96,
    tickLower: Number(params.tickLower),
    tickUpper: Number(params.tickUpper),
    amount0Desired: params.amount0Desired,
    amount1Desired: params.amount1Desired,
    slippageBps: 50n,
  });
}

test.mock.method(Date, 'now', () => NOW_MS);

test('sin swaps propios por el pool, los mínimos son los de la banda alrededor del slot0', async () => {
  const plan = await prepare(
    { WETH: 10n ** 18n, USDC: 3_000_000_000n, ETH: 10n ** 17n },
    { totalUsdTarget: 2000, targetWeightToken0Pct: 50 },
  );
  assert.equal(plan.txPlan.filter((tx) => tx.kind === 'swap').length, 0);
  const params = decodedMint(plan);
  const expected = expectedAt(SQRT_PRICE_X96, params);
  assert.ok(params.amount0Min > 0n && params.amount1Min > 0n, 'ya no 0/0');
  assert.equal(params.amount0Min, expected.amount0Min);
  assert.equal(params.amount1Min, expected.amount1Min);
  assert.equal(plan.quoteSummary.mintMinimums.centre, 'slot0');
});

test('con swaps propios por el pool, la banda se centra en el precio tras ellos', async () => {
  const plan = await prepare(
    { USDC: 5_000_000_000n, ETH: 10n ** 16n },
    { totalUsdTarget: 2000, targetWeightToken0Pct: 70 },
  );
  const own = plan.swapPlan.filter((swap) => swap.routePoolAddress.toLowerCase() === TARGET_POOL.toLowerCase());
  assert.ok(own.length >= 1, 'el escenario tiene swaps por el pool destino');
  // Todos USDC -> WETH: cada uno sube √P lo que dice su cotización.
  const centre = SQRT_PRICE_X96 + BigInt(own.length) * (SQRT_AFTER_SWAP - SQRT_PRICE_X96);
  const params = decodedMint(plan);
  const expected = expectedAt(centre, params);
  const atSlot0 = expectedAt(SQRT_PRICE_X96, params);
  assert.notDeepEqual([expected.amount0Min, expected.amount1Min], [atSlot0.amount0Min, atSlot0.amount1Min]);
  assert.equal(params.amount0Min, expected.amount0Min);
  assert.equal(params.amount1Min, expected.amount1Min);
  assert.equal(plan.quoteSummary.mintMinimums.centre, 'after_own_swaps');
});

test('el centro del mint: slot0, tras los swaps propios, o ninguno si no se puede saber', () => {
  const { smartMintCentre } = prepareV3._internals;
  const Q = 2n ** 96n;
  const plan = (swapPlan, pre = Q) => ({ poolAddress: TARGET_POOL, sqrtPriceX96: pre.toString(), swapPlan });
  const through = (after) => ({ routePoolAddress: TARGET_POOL.toLowerCase(), sqrtPriceX96AfterRaw: after == null ? null : after.toString() });
  const elsewhere = { routePoolAddress: addr('0x92c63d0e701caae670c9415d91c474f686298f00'), sqrtPriceX96AfterRaw: '7' };

  assert.deepEqual(smartMintCentre(plan([])), { sqrtPriceX96: Q, centre: 'slot0' });
  assert.deepEqual(smartMintCentre(plan([elsewhere])), { sqrtPriceX96: Q, centre: 'slot0' });
  assert.deepEqual(smartMintCentre(plan([elsewhere, through((Q * 12n) / 10n)])), { sqrtPriceX96: (Q * 12n) / 10n, centre: 'after_own_swaps' });
  // Dos que suben √P: se suman sus subidas.
  assert.deepEqual(
    smartMintCentre(plan([through((Q * 11n) / 10n), through((Q * 12n) / 10n)])),
    { sqrtPriceX96: (Q * 13n) / 10n, centre: 'after_own_swaps' },
  );
  // Dos que lo bajan (entra token0): se suman en 1/√P. 1/√P pasa de 1 a 1.25 y a 1.5.
  const down = smartMintCentre(plan([through((Q * 4n) / 5n), through((Q * 4n) / 5n)]));
  assert.equal(down.centre, 'after_own_swaps');
  const diff = down.sqrtPriceX96 - (Q * 2n) / 3n;
  assert.ok(diff >= -1n && diff <= 1n, `redondeo de 1 wei como mucho (${diff})`);
  // Cotizado a precio spot (sin QuoterV2): no se sabe a dónde mueve el precio.
  assert.equal(smartMintCentre(plan([through(null)])), null);
  assert.equal(smartMintCentre({ poolAddress: TARGET_POOL, sqrtPriceX96: null, swapPlan: [] }), null);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const { createFakeChain } = require('../helpers/uniswap-fake-chain');
const abis = require('../../src/services/uniswap/abis');
const { computeV4PoolId } = require('../../src/services/uniswap-v4-helpers.service');
const prepareV3 = require('../../src/services/uniswap/actions/prepare-v3');
const prepareV4 = require('../../src/services/uniswap/actions/prepare-v4');
const { prepareCloseConversion } = require('../../src/services/uniswap/actions/close-to-stable');

// Cierre a estable: lo que se convierte es lo que devolvió el retiro, ni una
// estimación ni lo que la persona ya tuviera en la wallet. Cadena falsa.

const WALLET = ethers.getAddress('0x00000000000000000000000000000000a11ce000');
const WETH = ethers.getAddress('0x82af49447d8a07e3bd95bd0d56f35241523fbab1');
const USDC = ethers.getAddress('0xaf88d065e77c8cc2239327c5edb3a432268e5831');
const ARB = ethers.getAddress('0x912ce59144191c1204e64559fe8253a0e49e6548');
const V3_FACTORY = '0x1f98431c8ad98523631ae4a59f267346ea31f984';
const V3_NFPM = ethers.getAddress('0xc36442b4a4522e871399cd717abdd847ab11fe88');
const V3_QUOTER = '0x61ffe014ba17989e743c5f6cb21bf9697530b21e';
const ROUTER = ethers.getAddress('0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45');
const V4_POSM = ethers.getAddress('0xd88f38f930b7952f2db2432cb002e7abbf3dd869');
const V4_POOL_MANAGER = ethers.getAddress('0x360e68faccca8ca495c1b759fd9eee466db9fb32');
const V4_STATE_VIEW = '0x76fd297e2d437cd7f76d50f01afe6160f86e9990';
const POOL = ethers.getAddress('0xc6962004f452be9203591991d15f6b388e09e8d0');
const TICK = -196256; // ETH ~ 3000 USDC
const SQRT = 4339580607350357073330176n;
const eth = (n) => ethers.parseEther(String(n));
const usdc = (n) => ethers.parseUnits(String(n), 6);
const H = (c) => `0x${c.repeat(64)}`;
const sleeps = [];
const sleep = async (ms) => { sleeps.push(ms); };

const coder = ethers.AbiCoder.defaultAbiCoder();
const topicOf = (address) => ethers.zeroPadValue(address, 32);
const transfer = (token, from, to, amount) => ({
  address: token,
  topics: [ethers.id('Transfer(address,address,uint256)'), topicOf(from), topicOf(to)],
  data: coder.encode(['uint256'], [amount]),
});
const collect = (tokenId) => ({
  address: V3_NFPM,
  topics: [ethers.id('Collect(uint256,address,uint256,uint256)'), ethers.zeroPadValue(ethers.toBeHex(tokenId), 32)],
  data: coder.encode(['address', 'uint256', 'uint256'], [WALLET, 0, 0]),
});
const receipt = (hash, over = {}) => ({
  hash, status: 1, from: WALLET, to: V3_NFPM, blockNumber: 100, gasUsed: 0n, gasPrice: 0n, logs: [], ...over,
});
const v3Withdrawal = (token0, amount0, token1, amount1, over = {}) => receipt(H('a'), {
  logs: [transfer(token0, POOL, WALLET, amount0), transfer(token1, POOL, WALLET, amount1), collect(42)], ...over,
});

/** Precios en USD por token; el quoter aplica `haircut` (1 = sin pérdida). */
function buildV3Chain({
  token0 = WETH, token1 = USDC, liquidity = 0n, balances = {}, receipts = [], pending = [], haircut = 1, pools = () => true, tick = TICK, native = eth(1),
} = {}) {
  const chain = createFakeChain({ nativeUsdPrice: 3000 });
  const usd = { [WETH]: 3000, [USDC]: 1, [ARB]: 0.5 };
  const decimals = { [WETH]: 18, [USDC]: 6, [ARB]: 18 };
  const symbols = { [WETH]: 'WETH', [USDC]: 'USDC', [ARB]: 'ARB' };
  for (const token of Object.keys(usd)) {
    const queue = [].concat(balances[token] ?? 0n);
    chain.define(token, abis.ERC20_ABI, {
      symbol: () => [symbols[token]],
      decimals: () => [BigInt(decimals[token])],
      balanceOf: () => [queue.length > 1 ? queue.shift() : queue[0]],
      allowance: () => [0n],
    });
  }
  chain.define(V3_NFPM, abis.V3_POSITION_MANAGER_ABI, {
    ownerOf: () => [WALLET],
    positions: () => [0n, ethers.ZeroAddress, token0, token1, 500n, -197000n, -195500n, liquidity, 0n, 0n, 0n, 0n],
  });
  chain.define(V3_FACTORY, abis.V3_FACTORY_ABI, {
    getPool: (a, b, fee) => [pools(a, b, Number(fee)) ? POOL : ethers.ZeroAddress],
  });
  chain.define(POOL, abis.V3_POOL_ABI, { slot0: () => [SQRT, BigInt(tick), 0n, 1n, 1n, 0n, true], tickSpacing: () => [10n] });
  chain.define(V3_QUOTER, abis.V3_QUOTER_V2_ABI, {
    quoteExactInputSingle: (p) => {
      const value = Number(ethers.formatUnits(p.amountIn, decimals[p.tokenIn])) * usd[p.tokenIn] * haircut;
      return [ethers.parseUnits((value / usd[p.tokenOut]).toFixed(6), decimals[p.tokenOut]), SQRT, 1n, 100_000n];
    },
  });
  chain.setNativeBalance(WALLET, native);
  const byHash = new Map(receipts.map((r) => [r.hash, r]));
  chain.provider.getTransactionReceipt = async (hash) => byHash.get(hash) ?? null;
  chain.provider.waitForTransaction = async () => { throw new Error('timeout'); };
  chain.provider.getTransaction = async (hash) => (pending.includes(hash) ? { hash } : null);
  return chain;
}

async function withChain(chain, fn) {
  const restore = chain.install();
  try { return await fn(); } finally { restore(); }
}

const routerIface = new ethers.Interface(abis.V3_SWAP_ROUTER_ABI);
const swapOf = (tx) => routerIface.parseTransaction({ data: tx.data });
const kinds = (plan) => plan.txPlan.map((tx) => tx.kind);
const base = { network: 'arbitrum', version: 'v3', walletAddress: WALLET, positionIdentifier: '42', slippageBps: 100 };
const convert = (chain, withdrawTxHashes, over = {}) => withChain(chain, () => (
  prepareCloseConversion({ ...base, ...over, withdrawTxHashes }, { sleep })
));

test('v3: el plan que se revisa empieza por el retiro y dice cuándo rehacer la conversión', async () => {
  const chain = buildV3Chain({ liquidity: 1_500_000_000_000_000n });
  const plan = await withChain(chain, () => prepareV3.prepareCloseToUsdc({ ...base }));
  assert.equal(plan.action, 'close-to-usdc');
  assert.equal(plan.conversionAfterTx, 0);
  assert.equal(plan.txPlan[0].to, V3_NFPM);
  assert.deepEqual(kinds(plan).slice(1), ['approval', 'swap']);
  assert.equal(plan.quoteSummary.targetStableSymbol, 'USDC');
  assert.equal(plan.protectionImpact.willDeactivateProtection, true);
});

test('v3: convierte el 100% de lo recibido y no toca el WETH ni el USDC previos', async () => {
  const chain = buildV3Chain({
    balances: { [WETH]: eth(5), [USDC]: usdc(9000) }, // casi todo ya era de la persona
    receipts: [v3Withdrawal(WETH, eth('0.3123'), USDC, usdc(400))],
  });
  const plan = await convert(chain, [H('a')]);
  assert.deepEqual(kinds(plan), ['approval', 'swap']);
  const { args } = swapOf(plan.txPlan[1]);
  assert.equal(args.params.amountIn, eth('0.3123'));
  assert.equal(args.params.tokenOut, USDC);
  assert.equal(args.params.recipient, WALLET);
  assert.equal(args.params.amountOutMinimum, usdc('927.531')); // 936.9 - 1%
  assert.equal(plan.quoteSummary.expectedUsdcOut, '1327.531');
  assert.equal(plan.conversionAfterTx, undefined);
  assert.deepEqual(plan.priorTxHashes, [H('a')]);
});

test('v3: reintentar con el swap ya minado no convierte otra vez', async () => {
  const chain = buildV3Chain({
    balances: { [WETH]: eth(5), [USDC]: usdc(1300) },
    receipts: [
      v3Withdrawal(WETH, eth('0.3'), USDC, usdc(400)),
      receipt(H('b'), { to: ROUTER, blockNumber: 101, logs: [transfer(WETH, WALLET, POOL, eth('0.3')), transfer(USDC, POOL, WALLET, usdc(900))] }),
    ],
  });
  const plan = await convert(chain, [H('a'), H('b')]);
  assert.deepEqual(plan.txPlan, []);
  assert.equal(plan.quoteSummary.expectedUsdcOut, '1300.0');
  assert.deepEqual(plan.priorTxHashes, [H('a'), H('b')], 'el finalize necesita las dos');
});

test('v3: un swap revertido o descartado se repite entero y no llega al finalize', async () => {
  const chain = buildV3Chain({
    balances: { [WETH]: eth('0.3') },
    receipts: [
      v3Withdrawal(WETH, eth('0.3'), USDC, usdc(400)),
      receipt(H('b'), { to: ROUTER, status: 0, blockNumber: 101 }),
    ],
  });
  const plan = await convert(chain, [H('a'), H('b'), H('c')]); // c: la red no la conoce
  assert.equal(swapOf(plan.txPlan.at(-1)).args.params.amountIn, eth('0.3'));
  assert.deepEqual(plan.priorTxHashes, [H('a')]);
});

test('v3: con una tx pendiente no se prepara otro swap', async () => {
  const receipts = [v3Withdrawal(WETH, eth('0.3'), USDC, usdc(400))];
  const chain = buildV3Chain({ balances: { [WETH]: eth('0.3') }, receipts, pending: [H('b')] });
  await assert.rejects(convert(chain, [H('a'), H('b')]), /sigue pendiente/);
});

test('un nodo atrasado no pasa por «nada que convertir»', async () => {
  const receipts = [v3Withdrawal(WETH, eth('0.3'), USDC, usdc(400))];
  const lagging = buildV3Chain({ balances: { [WETH]: [0n, 0n, eth('0.3')], [USDC]: usdc(400) }, receipts });
  const plan = await convert(lagging, [H('a')]);
  assert.equal(swapOf(plan.txPlan.at(-1)).args.params.amountIn, eth('0.3'));

  const moved = buildV3Chain({ balances: { [WETH]: 0n, [USDC]: usdc(400) }, receipts });
  await assert.rejects(convert(moved, [H('a')]), /ya no tiene el WETH/);
});

test('rechaza un retiro revertido, una tx que no retira esta posición y un LP aún con liquidez', async () => {
  const reverted = buildV3Chain({ receipts: [v3Withdrawal(WETH, 1n, USDC, 1n, { status: 0 })] });
  await assert.rejects(convert(reverted, [H('a')]), /no se minó bien/);
  const other = buildV3Chain({ receipts: [receipt(H('a'), { logs: [transfer(WETH, POOL, WALLET, eth(1)), collect(43)] })] });
  await assert.rejects(convert(other, [H('a')]), /no retira esta posición/);
  const alive = buildV3Chain({ liquidity: 10n, receipts: [v3Withdrawal(WETH, 1n, USDC, 1n)] });
  await assert.rejects(convert(alive, [H('a')]), /todavía tiene liquidez/);
});

test('un pool sin liquidez no se come el capital, salvo que se acepte subiendo el slippage', async () => {
  const args = { balances: { [WETH]: eth('0.3') }, receipts: [v3Withdrawal(WETH, eth('0.3'), USDC, usdc(400))], haircut: 0.9 };
  await assert.rejects(convert(buildV3Chain(args), [H('a')]), /perdería ~10\.0%/);
  const accepted = await convert(buildV3Chain(args), [H('a')], { slippageBps: 1200 });
  assert.equal(accepted.txPlan.at(-1).kind, 'swap');
});

test('el polvo no bloquea el cierre ni gasta gas', async () => {
  const chain = buildV3Chain({
    balances: { [WETH]: 1000n, [USDC]: usdc(1300) }, receipts: [v3Withdrawal(WETH, 1000n, USDC, usdc(1300))],
  });
  const plan = await convert(chain, [H('a')]);
  assert.deepEqual(plan.txPlan, []);
  assert.equal(plan.quoteSummary.expectedReceipts[0].conversion, 'kept');
});

test('sin nativo para gas se desenvuelve la reserva antes de convertir', async () => {
  const chain = buildV3Chain({
    balances: { [WETH]: eth('0.3') }, receipts: [v3Withdrawal(WETH, eth('0.3'), USDC, usdc(400))], native: eth('0.0005'),
  });
  const plan = await convert(chain, [H('a')]);
  assert.deepEqual(kinds(plan), ['unwrap_native', 'approval', 'swap']);
  assert.equal(swapOf(plan.txPlan[2]).args.params.amountIn, eth('0.2985'));
});

test('par sin estable: los dos lados pasan a USDC, con dos saltos si no hay pool directo', async () => {
  const chain = buildV3Chain({
    token0: WETH, token1: ARB, tick: 87000, // ~6000 ARB por ETH
    balances: { [WETH]: eth('0.2'), [ARB]: eth(1200) },
    receipts: [v3Withdrawal(WETH, eth('0.2'), ARB, eth(1200))],
    pools: (a, b) => ![a, b].includes(ARB) || [a, b].includes(WETH), // ARB solo contra WETH
  });
  const plan = await convert(chain, [H('a')]);
  assert.equal(plan.quoteSummary.targetStableSymbol, 'USDC');
  const swaps = plan.txPlan.filter((tx) => tx.kind === 'swap').map(swapOf);
  assert.equal(swaps[0].name, 'exactInputSingle');
  assert.equal(swaps[0].args.params.amountIn, eth('0.2'));
  assert.equal(swaps[1].name, 'exactInput');
  const { path, amountIn, recipient } = swaps[1].args.params;
  assert.equal(amountIn, eth(1200));
  assert.equal(recipient, WALLET);
  assert.equal(ethers.dataLength(path), 66);
  assert.equal(ethers.getAddress(ethers.dataSlice(path, 0, 20)), ARB);
  assert.equal(ethers.getAddress(ethers.dataSlice(path, 23, 43)), WETH);
  assert.equal(ethers.getAddress(ethers.dataSlice(path, 46, 66)), USDC);
  assert.equal(plan.quoteSummary.swapPlan[1].via, 'WETH');
});

// ─── v4 con ETH nativo ────────────────────────────────────────────────

const V4_KEY = { currency0: ethers.ZeroAddress, currency1: USDC, fee: 500, tickSpacing: 10, hooks: ethers.ZeroAddress };
const V4_ID = computeV4PoolId(V4_KEY);
const int24 = (value) => BigInt.asUintN(24, BigInt(value));
const V4_INFO = ((BigInt(V4_ID) >> 56n) << 56n) | (int24(-195500) << 32n) | (int24(-197000) << 8n);
const v4Withdrawal = (amount1, over = {}) => receipt(H('a'), {
  to: V4_POSM,
  gasUsed: 200_000n,
  gasPrice: 10_000_000n,
  logs: [
    {
      address: V4_POOL_MANAGER,
      topics: [ethers.id('ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)'), V4_ID, topicOf(V4_POSM)],
      data: coder.encode(['int24', 'int24', 'int256', 'bytes32'], [-197000, -195500, -1000, ethers.zeroPadValue(ethers.toBeHex(42), 32)]),
    },
    transfer(USDC, V4_POOL_MANAGER, WALLET, amount1),
  ],
  ...over,
});

function buildV4Chain({ liquidity = 0n, receipts = [], nativeByBlock = {}, latest, ...rest } = {}) {
  const chain = buildV3Chain({ receipts, ...rest });
  chain.define(V4_POSM, abis.V4_POSITION_MANAGER_ABI, {
    ownerOf: () => [WALLET],
    getPoolAndPositionInfo: () => [[ethers.ZeroAddress, USDC, 500n, 10n, ethers.ZeroAddress], V4_INFO],
    getPositionLiquidity: () => [liquidity],
  });
  chain.define(V4_STATE_VIEW, abis.V4_STATE_VIEW_ABI, {
    getSlot0: () => [SQRT, BigInt(TICK), 0n, 500n], getLiquidity: () => [1n], getPositionInfo: () => [liquidity, 0n, 0n], getFeeGrowthInside: () => [0n, 0n],
  });
  chain.provider.getBalance = async (_address, block) => (block == null ? latest : nativeByBlock[block]);
  return chain;
}

test('v4 nativo: cambia el ETH recibido en una sola tx, sin wrap ni aprobación', async () => {
  const gas = 200_000n * 10_000_000n;
  const chain = buildV4Chain({
    receipts: [v4Withdrawal(usdc(400))],
    nativeByBlock: { 99: eth(2), 100: eth(2) + eth('0.25') - gas },
    latest: eth(2) + eth('0.25') - gas,
    balances: { [USDC]: usdc(400) },
  });
  const plan = await convert(chain, [H('a')], { version: 'v4' });
  assert.deepEqual(kinds(plan), ['swap']);
  assert.equal(BigInt(plan.txPlan[0].value), eth('0.25'), 'el gas del retiro no se descuenta de lo recibido');
  assert.equal(swapOf(plan.txPlan[0]).args.params.amountIn, eth('0.25'));
  assert.equal(swapOf(plan.txPlan[0]).args.params.tokenIn, WETH);
  assert.equal(plan.txPlan[0].to, ROUTER);
});

test('v4 nativo: conserva la reserva de gas y no reconvierte tras un swap minado', async () => {
  const low = buildV4Chain({
    receipts: [v4Withdrawal(usdc(400), { gasUsed: 0n })],
    nativeByBlock: { 99: 0n, 100: eth('0.25') }, latest: eth('0.25'), balances: { [USDC]: usdc(400) },
  });
  const plan = await convert(low, [H('a')], { version: 'v4' });
  assert.equal(BigInt(plan.txPlan[0].value), eth('0.248')); // reserva de arbitrum: 0.002

  const done = buildV4Chain({
    receipts: [
      v4Withdrawal(usdc(400), { gasUsed: 0n }),
      receipt(H('b'), { to: ROUTER, blockNumber: 101, logs: [transfer(USDC, POOL, WALLET, usdc(750))] }),
    ],
    nativeByBlock: { 99: eth(2), 100: eth('2.25'), 101: eth(2) }, latest: eth(2), balances: { [USDC]: usdc(1150) },
  });
  const again = await convert(done, [H('a'), H('b')], { version: 'v4' });
  assert.deepEqual(again.txPlan, []);
});

test('v4 nativo: el plan que se revisa tampoco envuelve', async () => {
  const chain = buildV4Chain({ liquidity: 1_200_000_000_000_000n, latest: eth(1) });
  const plan = await withChain(chain, () => prepareV4.prepareCloseToUsdcV4({ ...base, version: 'v4' }));
  assert.equal(plan.conversionAfterTx, 0);
  assert.deepEqual(kinds(plan), ['close_to_usdc_v4_withdraw', 'swap']);
});

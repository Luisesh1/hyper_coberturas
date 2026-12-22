const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const { createFakeChain } = require('../helpers/uniswap-fake-chain');
const abis = require('../../src/services/uniswap/abis');
const { createRedeployService, REDEPLOY_ABANDON_MS } = require('../../src/services/uniswap/redeploy.service');
const { getSqrtPriceX96AtTick } = require('../../src/services/uniswap/v4-tick-math');

// Redespliegue v3 en dos fases. La fase 1 (retiro y swap) ya se minó; esta
// pieza la registra con lo que liberó según los receipts, prepara la fase 2
// (aprobaciones y mint) al precio de ese momento y, si la persona no vuelve,
// la da por abandonada.

const NETWORK = 'arbitrum';
const WALLET = ethers.getAddress('0x00000000000000000000000000000000a11ce000');
const OTHER = ethers.getAddress('0x00000000000000000000000000000000000000cc');
const WETH = ethers.getAddress('0x82af49447d8a07e3bd95bd0d56f35241523fbab1');
const USDC = ethers.getAddress('0xaf88d065e77c8cc2239327c5edb3a432268e5831');
const V3_FACTORY = ethers.getAddress('0x1f98431c8ad98523631ae4a59f267346ea31f984');
const NPM = ethers.getAddress('0xc36442b4a4522e871399cd717abdd847ab11fe88');
const ROUTER = ethers.getAddress('0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45'); // SwapRouter02
const POOL = ethers.getAddress('0xc6962004f452be9203591991d15f6b388e09e8d0');
const TOKEN_ID = '424242';
const FEE = 500;
const TICK = -196256;
const NEW_TICK_LOWER = -197500;
const NEW_TICK_UPPER = -195000;

const erc20Events = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const npmEvents = new ethers.Interface(['event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)']);
const mintIface = new ethers.Interface(abis.V3_POSITION_MANAGER_ABI);

const log = (iface, address, name, args) => ({ address, ...iface.encodeEventLog(name, args) });
const WITHDRAW_HASH = `0x${'a1'.repeat(32)}`;
const SWAP_HASH = `0x${'b2'.repeat(32)}`;
const RECEIPTS = {
  [WITHDRAW_HASH]: {
    status: 1, from: WALLET, to: NPM, hash: WITHDRAW_HASH,
    logs: [
      log(npmEvents, NPM, 'Collect', [BigInt(TOKEN_ID), WALLET, 10n ** 18n, 3_000_000_000n]),
      log(erc20Events, WETH, 'Transfer', [POOL, WALLET, 10n ** 18n]),
      log(erc20Events, USDC, 'Transfer', [POOL, WALLET, 3_000_000_000n]),
    ],
  },
  [SWAP_HASH]: {
    status: 1, from: WALLET, to: ROUTER, hash: SWAP_HASH,
    logs: [
      log(erc20Events, WETH, 'Transfer', [WALLET, POOL, 2n * 10n ** 17n]),
      log(erc20Events, USDC, 'Transfer', [POOL, WALLET, 590_000_000n]),
    ],
  },
};
// Liberado: 0.8 WETH y 3590 USDC.
const RELEASED = { amount0Raw: 8n * 10n ** 17n, amount1Raw: 3_590_000_000n };

function buildChain({ balances }) {
  const chain = createFakeChain({ gasPrice: 10_000_000n, nativeUsdPrice: 3000 });
  for (const [token, symbol, decimals] of [[WETH, 'WETH', 18n], [USDC, 'USDC', 6n]]) {
    chain.define(token, abis.ERC20_ABI, {
      symbol: () => [symbol],
      decimals: () => [decimals],
      balanceOf: () => [balances[symbol]],
      allowance: () => [0n],
    });
  }
  // La posición vieja ya está vacía: la fase 1 la retiró entera.
  chain.define(NPM, abis.V3_POSITION_MANAGER_ABI, {
    ownerOf: () => [WALLET],
    positions: () => [0n, ethers.ZeroAddress, WETH, USDC, BigInt(FEE), -197000n, -195500n, 0n, 0n, 0n, 0n, 0n],
  });
  chain.define(V3_FACTORY, abis.V3_FACTORY_ABI, { getPool: () => [POOL] });
  chain.define(POOL, abis.V3_POOL_ABI, {
    slot0: () => [getSqrtPriceX96AtTick(TICK), BigInt(TICK), 0n, 1n, 1n, 0n, true],
    tickSpacing: () => [10n],
  });
  return chain;
}

function fakeRepo() {
  const rows = [];
  let nextId = 1;
  return {
    rows,
    async createRedeploying(record) {
      const existing = rows.find((r) => r.withdrawTxHashes[0] === record.withdrawTxHashes[0]);
      if (existing) return existing;
      const row = { ...record, id: nextId++, phase: 'redeploying', createdAt: record.now, abandonReason: null, newPositionIdentifier: null };
      rows.push(row);
      return row;
    },
    async getForUser(userId, id) { return rows.find((r) => r.id === id && r.userId === userId) || null; },
    async listLiveForUser(userId) { return rows.filter((r) => r.userId === userId && r.phase === 'redeploying'); },
    async findByWithdrawTxHash(hash) { return rows.find((r) => r.withdrawTxHashes[0].toLowerCase() === String(hash).toLowerCase()) || null; },
    async listLiveCreatedBefore(cutoff) { return rows.filter((r) => r.phase === 'redeploying' && r.createdAt <= cutoff); },
    async finish(id, { phase, abandonReason = null, newPositionIdentifier = null }) {
      const row = rows.find((r) => r.id === id && r.phase === 'redeploying');
      if (!row) return null;
      Object.assign(row, { phase, abandonReason, newPositionIdentifier });
      return row;
    },
  };
}

function setup({ balances = { WETH: 5n * 10n ** 18n, USDC: 20_000_000_000n } } = {}) {
  const chain = buildChain({ balances });
  const uninstall = chain.install();
  const repo = fakeRepo();
  const events = [];
  let now = 1_000_000;
  const service = createRedeployService({
    repo,
    loadReceipts: async (_network, hashes) => hashes.map((hash) => RECEIPTS[hash]),
    now: () => now,
    onEvent: (event) => events.push(event),
  });
  return { service, repo, events, uninstall, advance: (ms) => { now += ms; } };
}

const WITHDRAWN = {
  userId: 1,
  action: 'modify-range',
  network: NETWORK,
  walletAddress: WALLET,
  positionIdentifier: TOKEN_ID,
  tickLower: NEW_TICK_LOWER,
  tickUpper: NEW_TICK_UPPER,
  slippageBps: 100,
  txHashes: [WITHDRAW_HASH, SWAP_HASH],
};

test('registrar la fase 1 guarda lo liberado según los receipts y avisa', async (t) => {
  const { service, repo, events, uninstall } = setup();
  t.after(uninstall);
  const redeploy = await service.recordWithdrawn(WITHDRAWN);
  assert.equal(redeploy.phase, 'redeploying');
  assert.deepEqual(repo.rows[0].released, RELEASED);
  assert.deepEqual(redeploy.released, { amount0Raw: RELEASED.amount0Raw.toString(), amount1Raw: RELEASED.amount1Raw.toString() });
  assert.deepEqual(events.map((e) => e.type), ['withdrawn']);
  // Registrar la misma fase 1 otra vez no duplica nada.
  await service.recordWithdrawn(WITHDRAWN);
  assert.equal(repo.rows.length, 1);
});

test('la fase 2 mintea como mucho lo liberado aunque la wallet tenga más, con mínimos de la banda', async (t) => {
  const { service, uninstall } = setup();
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const plan = await service.prepareMint({ userId: 1, id });

  const mintTx = plan.txPlan.find((tx) => tx.kind === 'mint_position');
  const [params] = mintIface.decodeFunctionData('mint', mintTx.data);
  assert.equal(Number(params.tickLower), NEW_TICK_LOWER);
  assert.equal(Number(params.tickUpper), NEW_TICK_UPPER);
  assert.equal(params.recipient, WALLET);
  assert.ok(params.amount0Desired <= RELEASED.amount0Raw, 'token0 no pasa de lo liberado');
  assert.ok(params.amount1Desired <= RELEASED.amount1Raw, 'token1 no pasa de lo liberado');
  assert.ok(params.amount0Min > 0n && params.amount0Min <= params.amount0Desired);
  assert.ok(params.amount1Min > 0n && params.amount1Min <= params.amount1Desired);
  // Las aprobaciones son para el PositionManager y por lo que se mintea.
  const approvals = plan.txPlan.filter((tx) => tx.kind === 'approval');
  assert.equal(approvals.length, 2);
  assert.equal(plan.action, 'modify-range');
  assert.equal(plan.positionIdentifier, TOKEN_ID);
  assert.deepEqual(plan.priorTxHashes, [WITHDRAW_HASH, SWAP_HASH]);
  assert.equal(plan.quoteSummary.redeploy.id, id);
  assert.equal(plan.quoteSummary.redeploy.phase, 2);
});

test('tras un mint revertido la persona puede subir el slippage de la fase 2', async (t) => {
  const { service, uninstall } = setup();
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const decode = (plan) => mintIface.decodeFunctionData('mint', plan.txPlan.find((tx) => tx.kind === 'mint_position').data)[0];

  const base = await service.prepareMint({ userId: 1, id });
  const wider = await service.prepareMint({ userId: 1, id, slippageBps: 500 });
  assert.equal(base.quoteSummary.redeploy.slippageBps, WITHDRAWN.slippageBps);
  assert.equal(wider.quoteSummary.redeploy.slippageBps, 500);
  assert.ok(decode(wider).amount0Min < decode(base).amount0Min, 'banda más ancha, mínimos más bajos');
  assert.ok(decode(wider).amount1Min < decode(base).amount1Min);

  for (const bad of [0, 5001, 1.5, 'x']) {
    await assert.rejects(service.prepareMint({ userId: 1, id, slippageBps: bad }), { name: 'ValidationError' });
  }
});

test('si la wallet ya no tiene todo lo liberado, la fase 2 usa lo que hay', async (t) => {
  const { service, uninstall } = setup({ balances: { WETH: 3n * 10n ** 17n, USDC: 20_000_000_000n } });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const plan = await service.prepareMint({ userId: 1, id });
  const [params] = mintIface.decodeFunctionData('mint', plan.txPlan.find((tx) => tx.kind === 'mint_position').data);
  assert.ok(params.amount0Desired <= 3n * 10n ** 17n);
  assert.equal(plan.quoteSummary.redeploy.available.amount0Raw, (3n * 10n ** 17n).toString());
});

test('la fase 2 de otro usuario, o de un redespliegue ya cerrado, se rechaza', async (t) => {
  const { service, uninstall } = setup();
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  await assert.rejects(service.prepareMint({ userId: 2, id }), { name: 'NotFoundError' });
  await service.abandon({ userId: 1, id });
  await assert.rejects(service.prepareMint({ userId: 1, id }), { name: 'ValidationError' });
});

test('una fase 1 de otra wallet no se registra', async (t) => {
  const { service, uninstall } = setup();
  t.after(uninstall);
  await assert.rejects(service.recordWithdrawn({ ...WITHDRAWN, walletAddress: OTHER }), { name: 'ValidationError' });
});

test('dejar los fondos en la wallet cierra el redespliegue y avisa', async (t) => {
  const { service, events, uninstall } = setup();
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const done = await service.abandon({ userId: 1, id });
  assert.equal(done.phase, 'abandoned');
  assert.equal(done.abandonReason, 'user');
  assert.deepEqual(events.map((e) => e.type), ['withdrawn', 'abandoned']);
});

test('el finalize de la fase 2 lo cierra con la posición nueva', async (t) => {
  const { service, events, uninstall } = setup();
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const done = await service.markDoneFromFinalize({ txHashes: [WITHDRAW_HASH, SWAP_HASH, `0x${'c3'.repeat(32)}`], newPositionIdentifier: '424243' });
  assert.equal(done.id, id);
  assert.equal(done.phase, 'done');
  assert.equal(done.newPositionIdentifier, '424243');
  assert.deepEqual(events.map((e) => e.type), ['withdrawn', 'done']);
  // Un finalize que no es de un redespliegue no toca nada.
  assert.equal(await service.markDoneFromFinalize({ txHashes: [SWAP_HASH], newPositionIdentifier: '1' }), null);
});

test(`si nadie vuelve en ${REDEPLOY_ABANDON_MS / 3_600_000} h, se da por abandonado (los fondos siguen en la wallet)`, async (t) => {
  const { service, events, uninstall, advance } = setup();
  t.after(uninstall);
  await service.recordWithdrawn(WITHDRAWN);
  advance(REDEPLOY_ABANDON_MS - 1);
  assert.deepEqual(await service.abandonExpired(), []);
  advance(1);
  const [expired] = await service.abandonExpired();
  assert.equal(expired.phase, 'abandoned');
  assert.equal(expired.abandonReason, 'timeout');
  assert.deepEqual(events.map((e) => e.type), ['withdrawn', 'abandoned']);
});

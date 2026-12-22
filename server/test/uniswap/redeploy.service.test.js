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
    status: 1, from: WALLET, to: NPM, hash: WITHDRAW_HASH, blockNumber: 1234,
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

function fakeRepo({ otherOwner = false, abandonEffect = 'closes_hedge' } = {}) {
  const rows = [];
  let nextId = 1;
  return {
    rows,
    async createRedeploying(record) {
      const existing = rows.find((r) => r.userId === record.userId && r.withdrawTxHashes[0] === record.withdrawTxHashes[0]);
      if (existing) return existing;
      const row = {
        ...record, id: nextId++, phase: 'redeploying', createdAt: record.now, updatedAt: record.now,
        abandonReason: null, newPositionIdentifier: null, mintTxHash: null, lastRemindedAt: null,
      };
      rows.push(row);
      return row;
    },
    async getForUser(userId, id) { return rows.find((r) => r.id === id && r.userId === userId) || null; },
    async listLiveForUser(userId) { return rows.filter((r) => r.userId === userId && r.phase === 'redeploying'); },
    async findByWithdrawTxHash(userId, hash) {
      return rows.find((r) => r.userId === userId && r.withdrawTxHashes[0].toLowerCase() === String(hash).toLowerCase()) || null;
    },
    async listLiveIdleBefore(cutoff) { return rows.filter((r) => r.phase === 'redeploying' && r.updatedAt <= cutoff); },
    async touch(id, { now }) {
      const row = rows.find((r) => r.id === id && r.phase === 'redeploying');
      if (row) row.updatedAt = now;
      return row || null;
    },
    async setMintTxHash(id, txHash, { now }) {
      const row = rows.find((r) => r.id === id && r.phase === 'redeploying');
      if (!row) return null;
      Object.assign(row, { mintTxHash: String(txHash).toLowerCase(), updatedAt: now });
      return row;
    },
    async claimReminder(id, { now, minIntervalMs }) {
      const row = rows.find((r) => r.id === id && r.phase === 'redeploying');
      if (!row || (row.lastRemindedAt != null && now - row.lastRemindedAt < minIntervalMs)) return null;
      row.lastRemindedAt = now;
      return row;
    },
    async hasOtherOwner() { return otherOwner; },
    async abandonEffect() { return abandonEffect; },
    async finish(id, { phase, abandonReason = null, newPositionIdentifier = null }) {
      const row = rows.find((r) => r.id === id && r.phase === 'redeploying');
      if (!row) return null;
      Object.assign(row, { phase, abandonReason, newPositionIdentifier });
      return row;
    },
  };
}

function setup({
  balances = { WETH: 5n * 10n ** 18n, USDC: 20_000_000_000n },
  findMint = async () => ({ status: 'none' }),
  otherOwner = false,
  timeoutAbandons,
  readFloor = async () => '424250',
  migrateProtection = async () => ({ migratedCount: 0 }),
  abandonEffect,
} = {}) {
  const chain = buildChain({ balances });
  const uninstall = chain.install();
  const repo = fakeRepo({ otherOwner, ...(abandonEffect ? { abandonEffect } : {}) });
  const events = [];
  let now = 1_000_000;
  const mintChecks = [];
  const migrations = [];
  const service = createRedeployService({
    repo,
    loadReceipts: async (_network, hashes) => hashes.map((hash) => RECEIPTS[hash]),
    now: () => now,
    onEvent: (event) => events.push(event),
    findMint: async (row) => { mintChecks.push(row.id); return findMint(row); },
    ...(timeoutAbandons === undefined ? {} : { timeoutAbandons }),
    readFloor,
    migrateProtection: async (args) => { migrations.push(args); return migrateProtection(args); },
  });
  return { service, repo, events, uninstall, mintChecks, migrations, advance: (ms) => { now += ms; } };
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
  const done = await service.markDoneFromFinalize({ userId: 1, txHashes: [WITHDRAW_HASH, SWAP_HASH, `0x${'c3'.repeat(32)}`], newPositionIdentifier: '424243' });
  assert.equal(done.id, id);
  assert.equal(done.phase, 'done');
  assert.equal(done.newPositionIdentifier, '424243');
  assert.deepEqual(events.map((e) => e.type), ['withdrawn', 'done']);
  // Un finalize que no es de un redespliegue no toca nada.
  assert.equal(await service.markDoneFromFinalize({ userId: 1, txHashes: [SWAP_HASH], newPositionIdentifier: '1' }), null);
  // Ni el de otra persona con el mismo hash.
  assert.equal(await service.markDoneFromFinalize({ userId: 2, txHashes: [WITHDRAW_HASH], newPositionIdentifier: '1' }), null);
});

test(`si nadie vuelve en ${REDEPLOY_ABANDON_MS / 3_600_000} h, se da por abandonado (los fondos siguen en la wallet)`, async (t) => {
  const { service, events, uninstall, advance } = setup({ timeoutAbandons: true });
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

// ---- Revisión de B: doble mint, abandono con el LP nuevo vivo, pertenencia ----

const MINT_HASH = `0x${'c3'.repeat(32)}`;

test('la fila guarda el bloque del retiro', async (t) => {
  const { service, repo, uninstall } = setup();
  t.after(uninstall);
  await service.recordWithdrawn(WITHDRAWN);
  assert.equal(repo.rows[0].withdrawBlock, 1234);
});

test('una posición orquestada o protegida por otra cuenta no se registra', async (t) => {
  const { service, repo, events, uninstall } = setup({ otherOwner: true });
  t.after(uninstall);
  await assert.rejects(service.recordWithdrawn(WITHDRAWN), { name: 'ForbiddenError' });
  assert.equal(repo.rows.length, 0);
  assert.equal(events.length, 0);
});

test('el hash del mint se guarda en cuanto se envía', async (t) => {
  const { service, repo, uninstall } = setup();
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  await service.markMintSent({ userId: 1, id, txHash: MINT_HASH });
  assert.equal(repo.rows[0].mintTxHash, MINT_HASH);
  await assert.rejects(service.markMintSent({ userId: 2, id, txHash: MINT_HASH }), { name: 'NotFoundError' });
  await assert.rejects(service.markMintSent({ userId: 1, id, txHash: '0x12' }), { name: 'ValidationError' });
});

test('si el mint de la fase 2 ya se minó, preparar no arma otro: cierra el redespliegue', async (t) => {
  const { service, repo, events, uninstall } = setup({
    findMint: async () => ({ status: 'minted', tokenId: '999', txHash: MINT_HASH }),
  });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const out = await service.prepareMint({ userId: 1, id });
  assert.equal(out.alreadyMinted, true);
  assert.equal(out.newPositionIdentifier, '999');
  assert.equal(out.txPlan, undefined, 'sin nada que firmar');
  assert.deepEqual(out.finalize.txHashes, [WITHDRAW_HASH, SWAP_HASH, MINT_HASH]);
  assert.equal(repo.rows[0].phase, 'done');
  assert.deepEqual(events.map((e) => e.type), ['withdrawn', 'done']);
});

test('con un mint enviado sin confirmar, preparar y abandonar esperan (409)', async (t) => {
  const { service, repo, uninstall } = setup({ findMint: async () => ({ status: 'pending', txHash: MINT_HASH }) });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  await assert.rejects(service.prepareMint({ userId: 1, id }), (err) => err.status === 409 && err.code === 'REDEPLOY_MINT_PENDING');
  await assert.rejects(service.abandon({ userId: 1, id }), (err) => err.status === 409 && err.code === 'REDEPLOY_MINT_PENDING');
  assert.equal(repo.rows[0].phase, 'redeploying');
});

test('abandonar con el LP nuevo ya minado no abandona: lo cierra como terminado', async (t) => {
  const { service, repo, events, uninstall } = setup({
    findMint: async () => ({ status: 'minted', tokenId: '999', txHash: MINT_HASH }),
  });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const out = await service.abandon({ userId: 1, id });
  assert.equal(out.phase, 'done');
  assert.equal(out.alreadyMinted, true);
  assert.equal(repo.rows[0].newPositionIdentifier, '999');
  assert.deepEqual(events.map((e) => e.type), ['withdrawn', 'done'], 'nunca abandoned: la cobertura no se cierra');
});

test('si no se puede comprobar la cadena, no se abandona', async (t) => {
  const { service, repo, events, uninstall } = setup({ findMint: async () => { throw new Error('rpc caído'); } });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  await assert.rejects(service.abandon({ userId: 1, id }), (err) => err.status === 409 && err.code === 'REDEPLOY_CHAIN_UNCHECKED');
  assert.equal(repo.rows[0].phase, 'redeploying');
  assert.deepEqual(events.map((e) => e.type), ['withdrawn']);
});

test('el vencimiento comprueba la cadena por fila y cuenta desde la última actividad', async (t) => {
  const outcomes = new Map();
  const { service, repo, events, uninstall, advance } = setup({ timeoutAbandons: true, 
    findMint: async (row) => {
      const outcome = outcomes.get(row.id);
      if (outcome instanceof Error) throw outcome;
      return outcome || { status: 'none' };
    },
  });
  t.after(uninstall);
  const rows = [];
  for (const [i, hash] of [WITHDRAW_HASH, `0x${'d4'.repeat(32)}`, `0x${'e5'.repeat(32)}`, `0x${'f6'.repeat(32)}`].entries()) {
    RECEIPTS[hash] = RECEIPTS[hash] || { ...RECEIPTS[WITHDRAW_HASH], hash };
    rows.push(await service.recordWithdrawn({ ...WITHDRAWN, positionIdentifier: TOKEN_ID, txHashes: [hash], userId: 1 + i }));
  }
  outcomes.set(rows[0].id, { status: 'minted', tokenId: '999', txHash: MINT_HASH });
  outcomes.set(rows[1].id, { status: 'pending', txHash: MINT_HASH });
  outcomes.set(rows[2].id, new Error('rpc caído'));
  advance(REDEPLOY_ABANDON_MS - 10);
  // Preparar el mint es actividad: el plazo de la fila 4 vuelve a empezar.
  await service.prepareMint({ userId: 4, id: rows[3].id });
  advance(10);

  const closed = await service.abandonExpired();
  assert.deepEqual(closed.map((r) => [r.id, r.phase]), [[rows[0].id, 'done']]);
  assert.deepEqual(repo.rows.map((r) => r.phase), ['done', 'redeploying', 'redeploying', 'redeploying']);
  assert.deepEqual(events.filter((e) => e.type !== 'withdrawn').map((e) => e.type), ['done']);
});

test('sin liquidez posible al precio de ahora, la fase 2 no arma un mint que revertiría', async (t) => {
  const { service, uninstall } = setup({ balances: { WETH: 0n, USDC: 20_000_000_000n } });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  await assert.rejects(service.prepareMint({ userId: 1, id }), { name: 'ValidationError', message: /no alcanza/ });
});

test('decisión de la persona: pasadas 24 h no se abandona nada, solo se recuerda', async (t) => {
  const { REDEPLOY_TIMEOUT_ABANDONS } = require('../../src/services/uniswap/redeploy.service');
  assert.equal(REDEPLOY_TIMEOUT_ABANDONS, false);

  const { service, repo, events, uninstall, advance } = setup();
  t.after(uninstall);
  const row = await service.recordWithdrawn(WITHDRAWN);
  assert.equal(row.abandonsAt, null, 'sin plazo');
  advance(REDEPLOY_ABANDON_MS * 3);
  await service.sweepIdle();
  assert.equal(repo.rows[0].phase, 'redeploying', 'sigue vivo: el orquestador sigue esperando');
  assert.ok(!events.some((e) => e.type === 'abandoned'), 'nunca abandoned: la cobertura no se cierra');
  assert.deepEqual(events.map((e) => e.type), ['withdrawn', 'reminder']);
});

test('cada redespliegue vivo dice cuándo se da por abandonado (y nada si no hay plazo)', async (t) => {
  const { service, uninstall, advance } = setup({ timeoutAbandons: true });
  t.after(uninstall);
  const row = await service.recordWithdrawn(WITHDRAWN);
  assert.equal(row.abandonsAt, row.updatedAt + REDEPLOY_ABANDON_MS);
  advance(1000);
  await service.prepareMint({ userId: 1, id: row.id });
  const [live] = await service.listLive({ userId: 1 });
  assert.equal(live.abandonsAt, row.updatedAt + 1000 + REDEPLOY_ABANDON_MS, 'preparar reinicia el plazo');

  const other = setup({ timeoutAbandons: false });
  t.after(other.uninstall);
  assert.equal((await other.service.recordWithdrawn(WITHDRAWN)).abandonsAt, null);
});

test('un rango que no cae en el tick spacing del pool o fuera de los límites no se registra', async (t) => {
  const { service, repo, uninstall } = setup();
  t.after(uninstall);
  for (const bad of [
    { tickLower: WITHDRAWN.tickLower + 3 },
    { tickLower: -887280, tickUpper: WITHDRAWN.tickUpper },
  ]) {
    await assert.rejects(service.recordWithdrawn({ ...WITHDRAWN, ...bad }), { name: 'ValidationError', message: /rango/i }, JSON.stringify(bad));
  }
  assert.equal(repo.rows.length, 0);
});

test('al registrar la fase 1 se guarda el mayor tokenId de la wallet (piso del mint)', async (t) => {
  const { service, repo, uninstall } = setup();
  t.after(uninstall);
  await service.recordWithdrawn(WITHDRAWN);
  assert.equal(repo.rows[0].mintTokenFloor, '424250');
});

test('si no se puede leer la wallet para el piso, no se registra a medias (409, reintentable)', async (t) => {
  const { service, repo, events, uninstall } = setup({ readFloor: async () => { throw new Error('rpc caído'); } });
  t.after(uninstall);
  await assert.rejects(service.recordWithdrawn(WITHDRAWN), (err) => err.status === 409 && err.code === 'REDEPLOY_WALLET_UNREAD');
  assert.equal(repo.rows.length, 0);
  assert.equal(events.length, 0);
});

test('si el LP nuevo aparece sin hash, el servidor migra la protección al LP nuevo', async (t) => {
  const { service, migrations, uninstall } = setup({
    findMint: async () => ({ status: 'minted', tokenId: '999', txHash: null }),
  });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const out = await service.prepareMint({ userId: 1, id });
  assert.equal(out.finalize, null);
  assert.equal(out.protectionMigrated, true);
  assert.equal(migrations.length, 1);
  assert.deepEqual(
    { ...migrations[0], txHashes: undefined },
    {
      userId: 1, action: 'modify-range', network: 'arbitrum', version: 'v3', walletAddress: WALLET,
      oldPositionIdentifier: TOKEN_ID, newPositionIdentifier: '999', txHashes: undefined, refreshedSnapshot: null,
    }
  );
  // Una segunda vez (otra pestaña) no vuelve a migrar: la fila ya no está viva.
  await assert.rejects(service.prepareMint({ userId: 1, id }), { name: 'ValidationError' });
  assert.equal(migrations.length, 1);
});

test('el vencimiento que encuentra el LP nuevo también migra la protección', async (t) => {
  const { service, migrations, uninstall, advance } = setup({ timeoutAbandons: true, 
    findMint: async () => ({ status: 'minted', tokenId: '999', txHash: `0x${'c3'.repeat(32)}` }),
  });
  t.after(uninstall);
  await service.recordWithdrawn(WITHDRAWN);
  advance(REDEPLOY_ABANDON_MS + 1);
  await service.abandonExpired();
  assert.equal(migrations.length, 1);
  assert.equal(migrations[0].newPositionIdentifier, '999');
});

test('si migrar la protección falla, el redespliegue igual se cierra y se avisa que no se migró', async (t) => {
  const { service, repo, uninstall } = setup({
    findMint: async () => ({ status: 'minted', tokenId: '999', txHash: null }),
    migrateProtection: async () => { throw new Error('db caída'); },
  });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const out = await service.prepareMint({ userId: 1, id });
  assert.equal(repo.rows[0].phase, 'done');
  assert.equal(out.protectionMigrated, false);
});

test('cada redespliegue vivo dice qué pasa al dejar los fondos según quién gestiona el LP', async (t) => {
  for (const effect of ['closes_hedge', 'protection_stays', 'none']) {
    const { service, uninstall } = setup({ abandonEffect: effect });
    t.after(uninstall);
    const recorded = await service.recordWithdrawn(WITHDRAWN);
    assert.equal(recorded.abandonEffect, effect);
    const [live] = await service.listLive({ userId: 1 });
    assert.equal(live.abandonEffect, effect);
  }
});

test('con el NFT nuevo quemado, el redespliegue se cierra sin migrar la protección ni pedir finalize', async (t) => {
  const MINT = `0x${'c3'.repeat(32)}`;
  const { service, repo, events, migrations, uninstall } = setup({
    findMint: async () => ({ status: 'minted', tokenId: '999', txHash: MINT, burned: true }),
  });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  const out = await service.prepareMint({ userId: 1, id });
  assert.equal(out.alreadyMinted, true);
  assert.equal(out.burned, true);
  assert.equal(out.finalize, null, 'un finalize migraría la protección a un NFT que ya no existe');
  // Para el texto del modal: la protección sigue en el LP viejo (si la hay).
  assert.equal(out.protectionOnOldLp, true);
  assert.equal(repo.rows[0].phase, 'done');
  assert.equal(migrations.length, 0);
  assert.deepEqual(events.map((e) => e.type), ['withdrawn', 'done']);

  // El vencimiento tampoco queda atascado.
  const other = setup({ timeoutAbandons: true, findMint: async () => ({ status: 'minted', tokenId: '999', txHash: MINT, burned: true }) });
  t.after(other.uninstall);
  await other.service.recordWithdrawn(WITHDRAWN);
  other.advance(REDEPLOY_ABANDON_MS + 1);
  assert.equal((await other.service.abandonExpired()).length, 1);
  assert.equal(other.repo.rows[0].phase, 'done');
});

test('con el NFT quemado y sin cobertura, no se habla de protección', async (t) => {
  const { service, uninstall } = setup({
    abandonEffect: 'none',
    findMint: async () => ({ status: 'minted', tokenId: '999', txHash: `0x${'c3'.repeat(32)}`, burned: true }),
  });
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  assert.equal((await service.prepareMint({ userId: 1, id })).protectionOnOldLp, false);
});

// ---- Recordatorio (decisión de la persona: el hedge sigue abierto) ----
// Regla: se recuerda cuando el redespliegue lleva 24 h sin actividad y el
// último recordatorio fue hace 24 h o más (o nunca). Se reserva en la base
// antes de avisar, así que un reinicio no repite el aviso.

test('el recordatorio sale a las 24 h sin actividad y como mucho una vez cada 24 h', async (t) => {
  const { service, repo, events, uninstall, advance } = setup();
  t.after(uninstall);
  await service.recordWithdrawn(WITHDRAWN);
  const reminders = () => events.filter((e) => e.type === 'reminder').length;

  advance(REDEPLOY_ABANDON_MS - 1);
  await service.sweepIdle();
  assert.equal(reminders(), 0, 'antes de las 24 h, nada');
  advance(1);
  await service.sweepIdle();
  assert.equal(reminders(), 1);
  assert.equal(typeof repo.rows[0].lastRemindedAt, 'number');
  await service.sweepIdle();
  advance(REDEPLOY_ABANDON_MS - 1);
  await service.sweepIdle();
  assert.equal(reminders(), 1, 'no más de uno cada 24 h');
  advance(1);
  await service.sweepIdle();
  assert.equal(reminders(), 2);
  assert.equal(repo.rows[0].phase, 'redeploying');
});

test('tras un reinicio (otra instancia, misma base) no se repite el recordatorio', async (t) => {
  const first = setup();
  t.after(first.uninstall);
  await first.service.recordWithdrawn(WITHDRAWN);
  first.advance(REDEPLOY_ABANDON_MS);
  await first.service.sweepIdle();
  assert.equal(first.events.filter((e) => e.type === 'reminder').length, 1);

  const events = [];
  const restarted = createRedeployService({
    repo: first.repo,
    loadReceipts: async () => [],
    now: () => first.repo.rows[0].lastRemindedAt + 60_000,
    onEvent: (event) => events.push(event),
    findMint: async () => ({ status: 'none' }),
  });
  await restarted.sweepIdle();
  assert.deepEqual(events, []);
});

test('la actividad (preparar el mint) reinicia la espera del recordatorio', async (t) => {
  const { service, events, uninstall, advance } = setup();
  t.after(uninstall);
  const { id } = await service.recordWithdrawn(WITHDRAWN);
  advance(REDEPLOY_ABANDON_MS - 1000);
  await service.prepareMint({ userId: 1, id });
  advance(1000);
  await service.sweepIdle();
  assert.equal(events.filter((e) => e.type === 'reminder').length, 0);
});

test('antes de recordar se mira la cadena: con el LP nuevo minado se cierra; en vuelo o sin red, no se recuerda', async (t) => {
  for (const [found, phase] of [
    [{ status: 'minted', tokenId: '999', txHash: `0x${'c3'.repeat(32)}` }, 'done'],
    [{ status: 'pending', txHash: `0x${'c3'.repeat(32)}` }, 'redeploying'],
    [new Error('rpc caído'), 'redeploying'],
  ]) {
    const { service, repo, events, uninstall, advance } = setup({
      findMint: async () => { if (found instanceof Error) throw found; return found; },
    });
    t.after(uninstall);
    await service.recordWithdrawn(WITHDRAWN);
    advance(REDEPLOY_ABANDON_MS);
    await service.sweepIdle();
    assert.equal(repo.rows[0].phase, phase);
    assert.equal(events.filter((e) => e.type === 'reminder').length, 0);
    assert.equal(repo.rows[0].lastRemindedAt, null, 'no se reserva un recordatorio que no salió');
  }
});

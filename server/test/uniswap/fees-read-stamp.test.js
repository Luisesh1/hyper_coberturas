const test = require('node:test');
const assert = require('node:assert/strict');

const onChainManager = require('../../src/services/onchain-manager.service');
const uniswapService = require('../../src/services/uniswap.service');

/**
 * `feesReadAt` es la prueba de que las comisiones se LEYERON. Un cero de relleno
 * (ticks, fee growth o decimales que fallan) no debe llevarla: con ella la
 * cobertura puede cerrarse sin vuelta atras.
 */
const WALLET = '0x00000000000000000000000000000000000000AA';
const Q128 = 2n ** 128n;
const LIQ = 10n ** 15n;
// Crecimiento que, con LIQ, son 0.19 tokens de 18 decimales en token1.
const GROWTH1 = (19n * 10n ** 16n * Q128) / LIQ;
let nextToken = 0x1000;

function chain({ failTicks = false, failGrowth = false, failDecimals = false, noMulticall = false } = {}) {
  // Direcciones nuevas por caso: los metadatos de token se guardan en memoria.
  const [token0, token1] = [nextToken++, nextToken++].map((n) => `0x${n.toString(16).padStart(40, '0')}`);
  const poolAddress = `0x${(nextToken++).toString(16).padStart(40, '0')}`;
  const fail = async () => { throw new Error('RPC'); };
  const tick = { feeGrowthOutside0X128: 0n, feeGrowthOutside1X128: 0n };
  // Fuera del rango por debajo: inside = outsideLower - outsideUpper.
  const lowerTick = { feeGrowthOutside0X128: 0n, feeGrowthOutside1X128: GROWTH1 };
  const slot0 = { tick: 0, sqrtPriceX96: 2n ** 96n };
  const position = {
    token0, token1, fee: 3000n, tickLower: 600n, tickUpper: 1200n, liquidity: LIQ,
    feeGrowthInside0LastX128: 0n, feeGrowthInside1LastX128: 0n, tokensOwed0: 0n, tokensOwed1: 0n,
  };
  const contract = {
    ownerOf: async () => WALLET,
    positions: async () => position,
    getPool: async () => poolAddress,
    tickSpacing: async () => 60n,
    symbol: async () => 'TOK',
    decimals: failDecimals ? fail : async () => 18n,
    balanceOf: async () => 0n,
    liquidity: async () => LIQ,
    slot0: async () => slot0,
    feeGrowthGlobal0X128: failGrowth ? fail : async () => 0n,
    feeGrowthGlobal1X128: failGrowth ? fail : async () => 5n * GROWTH1,
    ticks: failTicks ? fail : async (t) => (Number(t) === 600 ? lowerTick : tick),
    // v4
    getPoolAndPositionInfo: async () => [
      { currency0: token0, currency1: token1, fee: 3000n, tickSpacing: 60n, hooks: '0x0000000000000000000000000000000000000000' },
      (1200n << 32n) | (600n << 8n),
    ],
    getSlot0: async () => ({ ...slot0, protocolFee: 0n, lpFee: 3000n }),
    getLiquidity: async () => LIQ,
    getPositionLiquidity: async () => LIQ,
    getPositionInfo: async () => ({ liquidity: LIQ, feeGrowthInside0LastX128: 0n, feeGrowthInside1LastX128: 0n }),
    getFeeGrowthInside: failGrowth ? fail : async () => ({ feeGrowthInside0X128: 0n, feeGrowthInside1X128: GROWTH1 }),
  };
  const aggregate = async ({ calls }) => {
    if (noMulticall) throw new Error('sin multicall');
    return Promise.all(calls.map(async ({ method, args = [] }) => {
      try {
        return { success: true, value: await contract[method](...args), error: null };
      } catch (error) {
        return { success: false, value: null, error };
      }
    }));
  };
  return { contract, aggregate };
}

async function inspect(version, faults, { contract, aggregate } = chain(faults)) {
  const real = {};
  const fakes = { getProvider: () => ({}), getContract: () => contract, aggregate };
  for (const [key, fake] of Object.entries(fakes)) {
    real[key] = Object.getOwnPropertyDescriptor(onChainManager, key);
    onChainManager[key] = fake;
  }
  try {
    return await uniswapService.inspectPositionByIdentifier({
      userId: 1, wallet: WALLET, network: 'base', version, positionIdentifier: '7', lightweight: true,
    });
  } finally {
    for (const key of Object.keys(fakes)) {
      delete onChainManager[key];
      if (real[key]) Object.defineProperty(onChainManager, key, real[key]);
    }
  }
}

for (const version of ['v3', 'v4']) {
  test(`${version}: una lectura completa lleva su hora`, async () => {
    const before = Date.now();
    const pool = await inspect(version, {});
    assert.ok(Math.abs(Number(pool.unclaimedFees1) - 0.19) < 1e-6, `comisiones ${pool.unclaimedFees1}`);
    assert.ok(pool.feesReadAt >= before && pool.feesReadAt <= Date.now());
  });

  test(`${version}: con los decimales supuestos no hay sello, ni al repetir desde la cache`, async () => {
    const rpc = chain({ failDecimals: true });
    assert.equal((await inspect(version, null, rpc)).feesReadAt, null);
    rpc.contract.decimals = async () => 18n; // el RPC se recupera, la cache no
    assert.equal((await inspect(version, null, rpc)).feesReadAt, null);
  });
}

for (const noMulticall of [false, true]) {
  const route = noMulticall ? 'sin multicall' : 'con multicall';
  test(`v3 ${route}: sin los ticks las comisiones caen a cero y no llevan sello`, async () => {
    const pool = await inspect('v3', { failTicks: true, noMulticall });
    assert.equal(Number(pool.unclaimedFees1), 0, 'el cero falso existe');
    assert.equal(pool.feesReadAt, null);
  });

  test(`v3 ${route}: sin el fee growth global no hay sello`, async () => {
    const pool = await inspect('v3', { failGrowth: true, noMulticall });
    assert.equal(pool.feesReadAt, null);
  });
}

test('v4: sin comisiones legibles no hay foto', async () => {
  await assert.rejects(inspect('v4', { failGrowth: true }), /RPC/);
});

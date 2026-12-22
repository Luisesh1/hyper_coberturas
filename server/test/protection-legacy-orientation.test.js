/**
 * Revision C-1: una proteccion dinamica creada antes del arreglo H1 en un pool
 * con el estable como token0 tiene sus disparos guardados en el orden del pool
 * (~0.0003 WETH por USDC). El motor no puede volver a apuntarlos con el rango en
 * USD sin saber en que orden se guardaron: en cualquier fase guardada, la fila
 * se pausa y no se toca ninguna cobertura.
 *
 * La fila lleva el orden de sus precios (`hedgePriceOrientation`); si el motor
 * no puede establecerlo, no actua.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { ProtectedPoolDynamicService } = require('../src/services/protected-pool-dynamic.service');

const ETH = 3200;
const LO = 1 / 3500;
const HI = 1 / 3000;
const BUF = 0.01;

function row({ phase, token0Symbol = 'USDC', token1Symbol = 'WETH', hedgePriceOrientation, range = [LO, HI] }) {
  return {
    id: 5, userId: 1, accountId: 9, inferredAsset: 'ETH', protectionMode: 'dynamic',
    token0Symbol, token1Symbol, rangeLowerPrice: range[0], rangeUpperPrice: range[1],
    stopLossDifferencePct: 0.05, reentryBufferPct: BUF, breakoutConfirmDistancePct: 0.5, breakoutConfirmDurationSec: 0,
    dynamicState: { phase, regime: phase },
    hedges: { downside: { id: 1 }, upside: { id: 2 } },
    ...(hedgePriceOrientation !== undefined ? { hedgePriceOrientation } : {}),
  };
}

async function tick(protection, hedges) {
  const saved = [];
  const hedgeCalls = [];
  const svc = new ProtectedPoolDynamicService({
    protectedPoolRepository: { updateDynamicState: async (_u, _id, p) => { saved.push(p.dynamicState); } },
    hedgeRegistry: {
      getOrCreate: async () => ({
        getById: (id) => hedges[id],
        retargetPendingHedge: async (id, p) => { hedgeCalls.push({ id, kind: 'retarget', ...p }); },
        updateOpenHedgeDynamicAnchor: async (id, p) => { hedgeCalls.push({ id, kind: 'reanchor', ...p }); },
      }),
    },
    marketService: { getAllPrices: async () => ({ ETH: String(ETH) }) },
    logger: { info() {}, warn() {}, error() {} },
  });
  await svc.evaluateProtection(protection);
  return { saved, hedgeCalls };
}

// Lo que dejo el motor anterior: el mid en USD siempre por encima del borde
// superior en orden del pool, asi que confirmaba el regimen superior.
const LEGACY_UPPER = {
  1: { id: 1, status: 'entry_pending', direction: 'short', entryPrice: HI * (1 - BUF), dynamicAnchorPrice: HI * (1 - BUF), exitPrice: HI * (1 - BUF) * 1.0005 },
  2: { id: 2, status: 'entry_pending', direction: 'long', entryPrice: HI, dynamicAnchorPrice: HI, exitPrice: HI * 0.9995 },
};
// Un short ya abierto sin SL: pausar no puede poner un SL al precio viejo.
const LEGACY_OPEN = {
  1: { id: 1, status: 'entry_filled_pending_sl', direction: 'short', entryPrice: HI * (1 - BUF), dynamicAnchorPrice: HI * (1 - BUF), exitPrice: HI * (1 - BUF) * 1.0005 },
  2: { id: 2, status: 'entry_pending', direction: 'long', entryPrice: HI, dynamicAnchorPrice: HI, exitPrice: HI * 0.9995 },
};

const PHASES = [
  'upper_regime_confirmed',
  'confirming_upper_breakout',
  'neutral',
  'lower_regime_confirmed',
  'confirming_lower_breakout',
  'paused',
];

for (const phase of PHASES) {
  for (const [name, hedges] of [['pendientes', LEGACY_UPPER], ['short abierto', LEGACY_OPEN]]) {
    test(`C-1 fila antigua USDC/WETH en ${phase} (${name}): se pausa y no se toca ninguna cobertura`, async () => {
      const { saved, hedgeCalls } = await tick(row({ phase }), hedges);
      assert.deepEqual(hedgeCalls, []);
      assert.equal(saved.at(-1)?.phase, 'paused');
      assert.equal(saved.at(-1)?.recoveryStatus, 'price_orientation_unknown');
    });
  }
}

test('C-1 par sin estable (WETH/cbBTC) sin orden conocido: se pausa y no se toca nada', async () => {
  const { saved, hedgeCalls } = await tick(
    row({ phase: 'upper_regime_confirmed', token0Symbol: 'WETH', token1Symbol: 'cbBTC', range: [0.03, 0.04] }),
    LEGACY_UPPER,
  );
  assert.deepEqual(hedgeCalls, []);
  assert.equal(saved.at(-1)?.recoveryStatus, 'price_orientation_unknown');
});

test('C-1 un valor de orden desconocido tampoco se interpreta', async () => {
  const { saved, hedgeCalls } = await tick(row({ phase: 'neutral', hedgePriceOrientation: 'pool' }), LEGACY_UPPER);
  assert.deepEqual(hedgeCalls, []);
  assert.equal(saved.at(-1)?.recoveryStatus, 'price_orientation_unknown');
});

test('C-1 fila nueva USDC/WETH marcada en USD: el motor sigue funcionando', async () => {
  const usd = {
    1: { id: 1, status: 'waiting', direction: 'short', entryPrice: 3000, dynamicAnchorPrice: 3000, exitPrice: 3000 * 1.0005 },
    2: { id: 2, status: 'waiting', direction: 'long', entryPrice: 3500, dynamicAnchorPrice: 3500, exitPrice: 3500 * 0.9995 },
  };
  const { saved, hedgeCalls } = await tick(row({ phase: 'neutral', hedgePriceOrientation: 'volatile_usd' }), usd);
  assert.deepEqual(hedgeCalls, []);
  assert.equal(saved.at(-1)?.phase, 'neutral');
  assert.equal(saved.at(-1)?.recoveryStatus, null);
});

test('C-1 fila antigua WETH/USDC (estable token1): sus precios ya eran USD y sigue funcionando', async () => {
  const usd = {
    1: { id: 1, status: 'waiting', direction: 'short', entryPrice: 3000, dynamicAnchorPrice: 3000, exitPrice: 3000 * 1.0005 },
    2: { id: 2, status: 'waiting', direction: 'long', entryPrice: 3500, dynamicAnchorPrice: 3500, exitPrice: 3500 * 0.9995 },
  };
  const { saved, hedgeCalls } = await tick(
    row({ phase: 'neutral', token0Symbol: 'WETH', token1Symbol: 'USDC', range: [3000, 3500] }),
    usd,
  );
  assert.deepEqual(hedgeCalls, []);
  assert.equal(saved.at(-1)?.phase, 'neutral');
  assert.equal(saved.at(-1)?.recoveryStatus, null);
});

test('I-4 motor: fila nueva USDC/WBTC con rango estrecho lee el rango de los ticks, no del precio redondeado', async () => {
  const tickFor = (usd) => Math.round(Math.log(100 / usd) / Math.log(1.0001));
  const exact = (tick) => Math.pow(1.0001, tick) / 100;
  const tickLower = tickFor(102_000);
  const tickUpper = tickFor(98_000);
  const rounded = (tick) => Math.round(exact(tick) * 1e6) / 1e6;
  const usdLow = 1 / exact(tickUpper);
  const usdHigh = 1 / exact(tickLower);
  const protection = {
    ...row({ phase: 'neutral', token1Symbol: 'WBTC', hedgePriceOrientation: 'volatile_usd', range: [rounded(tickLower), rounded(tickUpper)] }),
    inferredAsset: 'BTC',
    poolSnapshot: { tickLower, tickUpper, token0: { symbol: 'USDC', decimals: 6 }, token1: { symbol: 'WBTC', decimals: 8 } },
  };
  const hedges = {
    1: { id: 1, status: 'waiting', direction: 'short', entryPrice: usdLow, dynamicAnchorPrice: usdLow, exitPrice: usdLow * 1.0005 },
    2: { id: 2, status: 'waiting', direction: 'long', entryPrice: usdHigh, dynamicAnchorPrice: usdHigh, exitPrice: usdHigh * 0.9995 },
  };
  const saved = [];
  const hedgeCalls = [];
  const svc = new ProtectedPoolDynamicService({
    protectedPoolRepository: { updateDynamicState: async (_u, _id, p) => { saved.push(p.dynamicState); } },
    hedgeRegistry: {
      getOrCreate: async () => ({
        getById: (id) => hedges[id],
        retargetPendingHedge: async (id, p) => { hedgeCalls.push({ id, ...p }); },
        updateOpenHedgeDynamicAnchor: async (id, p) => { hedgeCalls.push({ id, ...p }); },
      }),
    },
    marketService: { getAllPrices: async () => ({ BTC: '100500' }) },
    logger: { info() {}, warn() {}, error() {} },
  });
  await svc.evaluateProtection(protection);
  assert.deepEqual(hedgeCalls, []);
  assert.equal(saved.at(-1)?.phase, 'neutral', JSON.stringify(saved.at(-1)));
});

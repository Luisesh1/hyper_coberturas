/**
 * Escrituras parciales de protected_uniswap_pools contra Postgres real. Solo
 * corre con TEST_DATABASE_URL apuntando a una base desechable: cada test aplica
 * las migraciones en un esquema temporal y lo borra al terminar.
 *
 * Fija, columna por columna, que hace cada update cuando un campo viene, no
 * viene o viene null: unas columnas se conservan (COALESCE) y otras se pisan
 * (un campo ausente escribe NULL). La maquina delta-neutral relee estas filas
 * en cada tick, asi que cambiar esa semantica cambia lo que decide.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSchema } = require('./helpers/pg-schema');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';

const WALLET = `0x${'2'.repeat(40)}`;

// Estado de partida: todas las columnas que tocan los updates tienen valor.
const SEED = {
  userId: 1,
  accountId: 1,
  network: 'arbitrum',
  version: 'v3',
  walletAddress: WALLET,
  poolAddress: `0x${'3'.repeat(40)}`,
  token0Symbol: 'WETH',
  token1Symbol: 'USDC',
  rangeLowerPrice: 2800,
  rangeUpperPrice: 3200,
  priceCurrent: 3000,
  inferredAsset: 'ETH',
  hedgeSize: 1.5,
  hedgeNotionalUsd: 4500,
  configuredHedgeNotionalUsd: 4500,
  valueMultiplier: 1,
  protectionMode: 'delta_neutral',
  reentryBufferPct: 0.01,
  flipCooldownSec: 30,
  maxSequentialFlips: 3,
  breakoutConfirmDistancePct: 0.02,
  breakoutConfirmDurationSec: 60,
  dynamicState: { phase: 'seed' },
  strategyState: { status: 'seed' },
  leverage: 3,
  strategyEngineVersion: 'v2',
  snapshotStatus: 'ready',
  snapshotFreshAt: 100,
  snapshotHash: 'hash-seed',
  nextEligibleAttemptAt: 200,
  cooldownReason: 'cooldown-seed',
  lastDecision: 'hold',
  lastDecisionReason: 'reason-seed',
  trackingErrorQty: 0.1,
  trackingErrorUsd: 300,
  executionMode: 'ioc',
  poolSnapshot: { seed: true },
  timeInRangeMs: 10,
  timeTrackedMs: 20,
  timeInRangePct: 50,
  rangeLastStateInRange: true,
  rangeLastStateAt: 300,
  rangeComputedAt: 400,
  rangeFrozenAt: null,
  createdAt: 1,
};

// Como devuelve pg cada columna sembrada (numeric y bigint llegan como texto).
const SEEDED = {
  strategy_state_json: '{"status":"seed"}',
  price_current: '3000',
  hedge_size: '1.5',
  hedge_notional_usd: '4500',
  snapshot_status: 'ready',
  snapshot_fresh_at: '100',
  snapshot_hash: 'hash-seed',
  next_eligible_attempt_at: '200',
  cooldown_reason: 'cooldown-seed',
  last_decision: 'hold',
  last_decision_reason: 'reason-seed',
  tracking_error_qty: '0.1',
  tracking_error_usd: '300',
  execution_mode: 'ioc',
  updated_at: '1',
};

const STRATEGY_COLUMNS = Object.keys(SEEDED);

async function setup(t) {
  const scoped = await createSchema(t, DATABASE_URL);
  const repo = require('../src/repositories/protected-uniswap-pool.repository');
  // Aqui solo importa la fila de la proteccion, no su usuario ni su cuenta.
  const { rows: keys } = await scoped.query(
    "SELECT conname FROM pg_constraint WHERE conrelid = 'protected_uniswap_pools'::regclass AND contype = 'f'",
  );
  for (const { conname } of keys) {
    await scoped.query(`ALTER TABLE protected_uniswap_pools DROP CONSTRAINT "${conname}"`);
  }
  let positions = 0;
  const seed = async (overrides = {}) => {
    positions += 1;
    return repo.create({ ...SEED, positionIdentifier: `pos-${positions}`, ...overrides });
  };
  const read = async (id, columns = STRATEGY_COLUMNS) => {
    const { rows } = await scoped.query(
      `SELECT ${columns.join(', ')} FROM protected_uniswap_pools WHERE id = $1`,
      [id],
    );
    return rows[0];
  };
  return { repo, seed, read };
}

test('updateStrategyState contra Postgres', { skip }, async (t) => {
  const { repo, seed, read } = await setup(t);

  await t.test('la fila sembrada tiene valor en todas las columnas', async () => {
    const id = await seed();
    assert.deepEqual(await read(id), SEEDED);
  });

  // Columnas que se conservan si el campo no viene o viene null.
  const KEPT = {
    price_current: '3000',
    hedge_size: '1.5',
    hedge_notional_usd: '4500',
    snapshot_status: 'ready',
    snapshot_fresh_at: '100',
    snapshot_hash: 'hash-seed',
    next_eligible_attempt_at: '200',
    last_decision: 'hold',
    tracking_error_qty: '0.1',
    tracking_error_usd: '300',
    execution_mode: 'ioc',
  };
  // Columnas que se pisan con NULL si el campo no viene o viene null.
  const OVERWRITTEN_WITH_NULL = {
    strategy_state_json: null,
    cooldown_reason: null,
    last_decision_reason: null,
  };

  await t.test('sin campos: conserva las COALESCE y pone NULL en estado, cooldown y motivo', async () => {
    const id = await seed();
    assert.equal(await repo.updateStrategyState(1, id, { updatedAt: 9 }), id);
    assert.deepEqual(await read(id), { ...KEPT, ...OVERWRITTEN_WITH_NULL, updated_at: '9' });
  });

  await t.test('con null explicito: lo mismo que sin campos', async () => {
    const id = await seed();
    await repo.updateStrategyState(1, id, {
      strategyState: null,
      priceCurrent: null,
      hedgeSize: null,
      hedgeNotionalUsd: null,
      snapshotStatus: null,
      snapshotFreshAt: null,
      snapshotHash: null,
      nextEligibleAttemptAt: null,
      cooldownReason: null,
      lastDecision: null,
      lastDecisionReason: null,
      trackingErrorQty: null,
      trackingErrorUsd: null,
      executionMode: null,
      updatedAt: 9,
    });
    assert.deepEqual(await read(id), { ...KEPT, ...OVERWRITTEN_WITH_NULL, updated_at: '9' });
  });

  await t.test('con todos los campos: escribe cada uno', async () => {
    const id = await seed();
    await repo.updateStrategyState(1, id, {
      strategyState: { status: 'next', n: 2 },
      priceCurrent: 3100.5,
      hedgeSize: 2.25,
      hedgeNotionalUsd: 6975,
      snapshotStatus: 'stale',
      snapshotFreshAt: 101,
      snapshotHash: 'hash-next',
      nextEligibleAttemptAt: 201,
      cooldownReason: 'cooldown-next',
      lastDecision: 'rebalance',
      lastDecisionReason: 'reason-next',
      trackingErrorQty: 0.2,
      trackingErrorUsd: 620,
      executionMode: 'twap',
      updatedAt: 9,
    });
    assert.deepEqual(await read(id), {
      strategy_state_json: '{"status":"next","n":2}',
      price_current: '3100.5',
      hedge_size: '2.25',
      hedge_notional_usd: '6975',
      snapshot_status: 'stale',
      snapshot_fresh_at: '101',
      snapshot_hash: 'hash-next',
      next_eligible_attempt_at: '201',
      cooldown_reason: 'cooldown-next',
      last_decision: 'rebalance',
      last_decision_reason: 'reason-next',
      tracking_error_qty: '0.2',
      tracking_error_usd: '620',
      execution_mode: 'twap',
      updated_at: '9',
    });
  });

  await t.test('cada columna por separado: solo cambia la suya y las que se pisan', async () => {
    const single = {
      strategyState: ['strategy_state_json', { solo: 1 }, '{"solo":1}'],
      priceCurrent: ['price_current', 1, '1'],
      hedgeSize: ['hedge_size', 1, '1'],
      hedgeNotionalUsd: ['hedge_notional_usd', 1, '1'],
      snapshotStatus: ['snapshot_status', 'x', 'x'],
      snapshotFreshAt: ['snapshot_fresh_at', 1, '1'],
      snapshotHash: ['snapshot_hash', 'x', 'x'],
      nextEligibleAttemptAt: ['next_eligible_attempt_at', 1, '1'],
      cooldownReason: ['cooldown_reason', 'x', 'x'],
      lastDecision: ['last_decision', 'x', 'x'],
      lastDecisionReason: ['last_decision_reason', 'x', 'x'],
      trackingErrorQty: ['tracking_error_qty', 1, '1'],
      trackingErrorUsd: ['tracking_error_usd', 1, '1'],
      executionMode: ['execution_mode', 'x', 'x'],
    };
    for (const [field, [column, value, stored]] of Object.entries(single)) {
      const id = await seed();
      await repo.updateStrategyState(1, id, { [field]: value, updatedAt: 9 });
      assert.deepEqual(
        await read(id),
        { ...KEPT, ...OVERWRITTEN_WITH_NULL, updated_at: '9', [column]: stored },
        `solo ${field}`,
      );
    }
  });

  await t.test('valores falsos pero presentes: 0 y cadena vacia se escriben; estado falso pone NULL', async () => {
    const id = await seed();
    await repo.updateStrategyState(1, id, {
      strategyState: 0,
      priceCurrent: 0,
      hedgeSize: 0,
      hedgeNotionalUsd: 0,
      snapshotStatus: '',
      snapshotFreshAt: 0,
      snapshotHash: '',
      nextEligibleAttemptAt: 0,
      cooldownReason: '',
      lastDecision: '',
      lastDecisionReason: '',
      trackingErrorQty: 0,
      trackingErrorUsd: 0,
      executionMode: '',
      updatedAt: 9,
    });
    assert.deepEqual(await read(id), {
      strategy_state_json: null,
      price_current: '0',
      hedge_size: '0',
      hedge_notional_usd: '0',
      snapshot_status: '',
      snapshot_fresh_at: '0',
      snapshot_hash: '',
      next_eligible_attempt_at: '0',
      cooldown_reason: '',
      last_decision: '',
      last_decision_reason: '',
      tracking_error_qty: '0',
      tracking_error_usd: '0',
      execution_mode: '',
      updated_at: '9',
    });
    // Un objeto vacio no es falso: se guarda como '{}'.
    await repo.updateStrategyState(1, id, { strategyState: {}, updatedAt: 10 });
    assert.equal((await read(id, ['strategy_state_json'])).strategy_state_json, '{}');
  });

  await t.test('clearNextEligibleAttemptAt: solo true literal anula la columna, y gana al valor', async () => {
    const id = await seed();
    await repo.updateStrategyState(1, id, { clearNextEligibleAttemptAt: 'true', updatedAt: 9 });
    assert.equal((await read(id)).next_eligible_attempt_at, '200', 'un string no cuenta');
    await repo.updateStrategyState(1, id, { clearNextEligibleAttemptAt: 1, updatedAt: 9 });
    assert.equal((await read(id)).next_eligible_attempt_at, '200', 'un 1 no cuenta');
    await repo.updateStrategyState(1, id, { nextEligibleAttemptAt: 555, clearNextEligibleAttemptAt: true, updatedAt: 9 });
    assert.equal((await read(id)).next_eligible_attempt_at, null);
    await repo.updateStrategyState(1, id, { nextEligibleAttemptAt: 556, updatedAt: 9 });
    assert.equal((await read(id)).next_eligible_attempt_at, '556');
  });

  await t.test('sin updatedAt usa la hora actual', async () => {
    const id = await seed();
    const before = Date.now();
    await repo.updateStrategyState(1, id, {});
    const after = Date.now();
    const updatedAt = Number((await read(id)).updated_at);
    assert.ok(updatedAt >= before && updatedAt <= after, `${updatedAt} fuera de [${before}, ${after}]`);
  });

  await t.test('solo toca la fila del usuario y devuelve null si no es suya o no existe', async () => {
    const id = await seed();
    assert.equal(await repo.updateStrategyState(2, id, { strategyState: { x: 1 }, updatedAt: 9 }), null);
    assert.deepEqual(await read(id), SEEDED);
    assert.equal(await repo.updateStrategyState(1, 999999, { updatedAt: 9 }), null);
  });

  await t.test('sin tercer argumento lanza, como hoy', async () => {
    const id = await seed();
    await assert.rejects(() => repo.updateStrategyState(1, id), TypeError);
  });

  await t.test('usa el executor que se le pasa', async () => {
    const id = await seed();
    const calls = [];
    const executor = { query: async (text, params) => { calls.push({ text, params }); return { rows: [{ id }] }; } };
    assert.equal(await repo.updateStrategyState(1, id, { updatedAt: 9 }, executor), id);
    assert.equal(calls.length, 1);
    assert.deepEqual(await read(id), SEEDED, 'no escribio por el pool por defecto');
  });
});

const DYNAMIC_COLUMNS = [
  'dynamic_state_json',
  'reentry_buffer_pct',
  'flip_cooldown_sec',
  'max_sequential_flips',
  'breakout_confirm_distance_pct',
  'breakout_confirm_duration_sec',
  'updated_at',
];

test('updateDynamicState contra Postgres', { skip }, async (t) => {
  const { repo, seed, read } = await setup(t);
  const KEPT = {
    reentry_buffer_pct: '0.01',
    flip_cooldown_sec: 30,
    max_sequential_flips: 3,
    breakout_confirm_distance_pct: '0.02',
    breakout_confirm_duration_sec: 60,
  };

  await t.test('sin campos: conserva los ajustes y pone NULL en el estado dinamico', async () => {
    const id = await seed();
    assert.deepEqual(await read(id, DYNAMIC_COLUMNS), { dynamic_state_json: '{"phase":"seed"}', ...KEPT, updated_at: '1' });
    assert.equal(await repo.updateDynamicState(1, id, { updatedAt: 9 }), id);
    assert.deepEqual(await read(id, DYNAMIC_COLUMNS), { dynamic_state_json: null, ...KEPT, updated_at: '9' });
  });

  await t.test('con null explicito: lo mismo que sin campos', async () => {
    const id = await seed();
    await repo.updateDynamicState(1, id, {
      dynamicState: null,
      reentryBufferPct: null,
      flipCooldownSec: null,
      maxSequentialFlips: null,
      breakoutConfirmDistancePct: null,
      breakoutConfirmDurationSec: null,
      updatedAt: 9,
    });
    assert.deepEqual(await read(id, DYNAMIC_COLUMNS), { dynamic_state_json: null, ...KEPT, updated_at: '9' });
  });

  await t.test('con todos los campos, incluidos ceros: escribe cada uno', async () => {
    const id = await seed();
    await repo.updateDynamicState(1, id, {
      dynamicState: { phase: 'next' },
      reentryBufferPct: 0,
      flipCooldownSec: 0,
      maxSequentialFlips: 7,
      breakoutConfirmDistancePct: 0.5,
      breakoutConfirmDurationSec: 0,
      updatedAt: 9,
    });
    assert.deepEqual(await read(id, DYNAMIC_COLUMNS), {
      dynamic_state_json: '{"phase":"next"}',
      reentry_buffer_pct: '0',
      flip_cooldown_sec: 0,
      max_sequential_flips: 7,
      breakout_confirm_distance_pct: '0.5',
      breakout_confirm_duration_sec: 0,
      updated_at: '9',
    });
  });

  await t.test('un estado dinamico falso pone NULL', async () => {
    const id = await seed();
    await repo.updateDynamicState(1, id, { dynamicState: 0, updatedAt: 9 });
    assert.equal((await read(id, DYNAMIC_COLUMNS)).dynamic_state_json, null);
  });

  await t.test('devuelve null si la fila no es del usuario', async () => {
    const id = await seed();
    assert.equal(await repo.updateDynamicState(2, id, { dynamicState: { x: 1 }, updatedAt: 9 }), null);
    assert.equal((await read(id, DYNAMIC_COLUMNS)).dynamic_state_json, '{"phase":"seed"}');
  });
});

const DEACTIVATE_COLUMNS = [
  'status',
  'updated_at',
  'deactivated_at',
  'pool_snapshot_json',
  'time_in_range_ms',
  'time_tracked_ms',
  'time_in_range_pct',
  'range_last_state_in_range',
  'range_last_state_at',
  'range_computed_at',
  'range_frozen_at',
];

test('deactivate contra Postgres', { skip }, async (t) => {
  const { repo, seed, read } = await setup(t);
  const KEPT = {
    pool_snapshot_json: '{"seed":true}',
    time_in_range_ms: '10',
    time_tracked_ms: '20',
    time_in_range_pct: '50',
    range_last_state_in_range: true,
    range_last_state_at: '300',
    range_computed_at: '400',
  };

  await t.test('sin campos: conserva las metricas y congela el rango en la hora de baja', async () => {
    const id = await seed();
    assert.equal(await repo.deactivate(1, id, { deactivatedAt: 9 }), id);
    assert.deepEqual(await read(id, DEACTIVATE_COLUMNS), {
      status: 'inactive', updated_at: '9', deactivated_at: '9', ...KEPT, range_frozen_at: '9',
    });
  });

  await t.test('con null explicito: conserva todo y el rango congelado cae en la hora de baja', async () => {
    const id = await seed();
    await repo.deactivate(1, id, {
      deactivatedAt: 9,
      poolSnapshot: null,
      timeInRangeMs: null,
      timeTrackedMs: null,
      timeInRangePct: null,
      rangeLastStateInRange: null,
      rangeLastStateAt: null,
      rangeComputedAt: null,
      rangeFrozenAt: null,
    });
    assert.deepEqual(await read(id, DEACTIVATE_COLUMNS), {
      status: 'inactive', updated_at: '9', deactivated_at: '9', ...KEPT, range_frozen_at: '9',
    });
  });

  await t.test('un rango ya congelado no se mueve si no se manda otro', async () => {
    const id = await seed({ rangeFrozenAt: 77 });
    await repo.deactivate(1, id, { deactivatedAt: 9, rangeFrozenAt: null });
    assert.equal((await read(id, DEACTIVATE_COLUMNS)).range_frozen_at, '77');
    // Sin el campo, su default es la hora de baja y ese gana al guardado.
    const other = await seed({ rangeFrozenAt: 77 });
    await repo.deactivate(1, other, { deactivatedAt: 9 });
    assert.equal((await read(other, DEACTIVATE_COLUMNS)).range_frozen_at, '9');
  });

  await t.test('con todos los campos: escribe cada uno', async () => {
    const id = await seed();
    await repo.deactivate(1, id, {
      deactivatedAt: 9,
      poolSnapshot: { final: true },
      timeInRangeMs: 0,
      timeTrackedMs: 5,
      timeInRangePct: 0,
      rangeLastStateInRange: false,
      rangeLastStateAt: 6,
      rangeComputedAt: 7,
      rangeFrozenAt: 8,
    });
    assert.deepEqual(await read(id, DEACTIVATE_COLUMNS), {
      status: 'inactive',
      updated_at: '9',
      deactivated_at: '9',
      pool_snapshot_json: '{"final":true}',
      time_in_range_ms: '0',
      time_tracked_ms: '5',
      time_in_range_pct: '0',
      range_last_state_in_range: false,
      range_last_state_at: '6',
      range_computed_at: '7',
      range_frozen_at: '8',
    });
  });

  await t.test('devuelve null si la fila no es del usuario', async () => {
    const id = await seed();
    assert.equal(await repo.deactivate(2, id, { deactivatedAt: 9 }), null);
    assert.equal((await read(id, DEACTIVATE_COLUMNS)).status, 'active');
  });
});

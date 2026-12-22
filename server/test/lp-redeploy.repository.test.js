/**
 * (a) mapRow: unitario.
 * (b) Integración contra Postgres real (REDEPLOY_TEST_DATABASE_URL o
 *     TEST_DATABASE_URL): aplica todas las migraciones en un esquema temporal
 *     (nunca toca public) y lo borra al terminar.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const repoModule = require('../src/repositories/lp-redeploy.repository');

const DATABASE_URL = process.env.REDEPLOY_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'REDEPLOY_TEST_DATABASE_URL / TEST_DATABASE_URL no definido';

test('mapRow del redespliegue convierte importes a BigInt y JSON', () => {
  const row = repoModule.mapRow({
    id: '3', user_id: '1', action: 'modify-range', network: 'arbitrum', version: 'v3',
    wallet_address: '0xW', position_identifier: '77', tick_lower: '-200', tick_upper: '200',
    slippage_bps: '100', withdraw_tx_hashes_json: '["0xa","0xb"]',
    released_amount0_raw: '1000000000000000000000000', released_amount1_raw: '5',
    phase: 'redeploying', abandon_reason: null, new_position_identifier: null,
    created_at: '10', updated_at: '11', finished_at: null,
  });
  assert.equal(row.id, 3);
  assert.equal(row.tickLower, -200);
  assert.deepEqual(row.withdrawTxHashes, ['0xa', '0xb']);
  assert.equal(row.released.amount0Raw, 10n ** 24n);
  assert.equal(row.finishedAt, null);
  assert.equal(repoModule.mapRow(null), null);
});

test('repositorio de redespliegues contra Postgres', { skip }, async (t) => {
  const { Pool } = require('pg');
  const schema = `redeploy_test_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const scoped = new Pool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  t.after(async () => {
    await scoped.query(`DROP SCHEMA ${schema} CASCADE`);
    await scoped.end();
  });
  const dir = path.join(__dirname, '../src/db/migrations');
  for (const f of fs.readdirSync(dir).filter((name) => /^\d+_.*\.sql$/.test(name)).sort()) {
    await scoped.query(fs.readFileSync(path.join(dir, f), 'utf8'));
  }
  const { rows: [user] } = await scoped.query(
    `INSERT INTO users (username, password_hash, name, created_at, updated_at)
     VALUES ('redeploy_t', 'x', 'r', 1, 1) RETURNING id`
  );

  const record = {
    userId: Number(user.id), action: 'modify-range', network: 'arbitrum', walletAddress: '0xWallet',
    positionIdentifier: '77', tickLower: -200, tickUpper: 200, slippageBps: 100,
    withdrawTxHashes: ['0xAA', '0xbb'], released: { amount0Raw: 10n ** 18n, amount1Raw: 3_000_000_000n }, now: 1000,
  };
  const created = await repoModule.createRedeploying(record, scoped);
  assert.equal(created.phase, 'redeploying');
  assert.equal(created.released.amount0Raw, 10n ** 18n);

  // La misma fase 1 otra vez: devuelve la misma fila, no crea otra.
  const again = await repoModule.createRedeploying({ ...record, now: 2000 }, scoped);
  assert.equal(again.id, created.id);

  // Otra fase 1 para la misma posición mientras la primera sigue viva: no.
  await assert.rejects(
    repoModule.createRedeploying({ ...record, withdrawTxHashes: ['0xcc'] }, scoped),
    (err) => err.status === 409 && err.code === 'REDEPLOY_ALREADY_LIVE',
  );

  assert.equal((await repoModule.listLiveForUser(record.userId, { walletAddress: '0xwallet' }, scoped)).length, 1);
  assert.equal((await repoModule.findLiveForPosition({ userId: record.userId, network: 'arbitrum', walletAddress: '0xWALLET', positionIdentifier: '77' }, scoped)).id, created.id);
  assert.equal((await repoModule.listLiveIdleBefore(999, scoped)).length, 0);
  assert.equal((await repoModule.listLiveIdleBefore(1000, scoped)).length, 1);
  assert.equal((await repoModule.getForUser(record.userId + 1, created.id, scoped)), null);

  const done = await repoModule.finish(created.id, { phase: 'done', newPositionIdentifier: '78', now: 3000 }, scoped);
  assert.equal(done.phase, 'done');
  assert.equal(done.newPositionIdentifier, '78');
  // Ya no está viva: un segundo cierre no hace nada.
  assert.equal(await repoModule.finish(created.id, { phase: 'abandoned', abandonReason: 'timeout' }, scoped), null);
  assert.equal((await repoModule.listLiveForUser(record.userId, {}, scoped)).length, 0);
});

test('redespliegues por usuario: aislados, con conflicto claro, hash del mint y plazo por actividad', { skip }, async (t) => {
  const { Pool } = require('pg');
  const schema = `redeploy_test2_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const scoped = new Pool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  t.after(async () => {
    await scoped.query(`DROP SCHEMA ${schema} CASCADE`);
    await scoped.end();
  });
  const dir = path.join(__dirname, '../src/db/migrations');
  for (const f of fs.readdirSync(dir).filter((name) => /^\d+_.*\.sql$/.test(name)).sort()) {
    await scoped.query(fs.readFileSync(path.join(dir, f), 'utf8'));
  }
  const users = [];
  for (const name of ['victima', 'otro']) {
    const { rows: [u] } = await scoped.query(
      `INSERT INTO users (username, password_hash, name, created_at, updated_at) VALUES ($1, 'x', 'r', 1, 1) RETURNING id`,
      [name]
    );
    users.push(Number(u.id));
  }
  const [victim, other] = users;
  const record = {
    userId: victim, action: 'modify-range', network: 'arbitrum', walletAddress: '0xWallet',
    positionIdentifier: '77', tickLower: -200, tickUpper: 200, slippageBps: 100, withdrawBlock: 123,
    // Mayor tokenId de la wallet al registrar: enteros de 256 bits, como texto.
    mintTokenFloor: '115792089237316195423570985008687907853269984665640564039457584007913129639935',
    withdrawTxHashes: ['0xAA'], released: { amount0Raw: 1n, amount1Raw: 2n }, now: 1000,
  };

  // Otra cuenta registra primero el hash público de la víctima: queda en SU cuenta.
  const foreign = await repoModule.createRedeploying({ ...record, userId: other }, scoped);
  const mine = await repoModule.createRedeploying(record, scoped);
  assert.notEqual(mine.id, foreign.id);
  assert.equal(mine.userId, victim);
  assert.equal(mine.withdrawBlock, 123);
  assert.equal(mine.mintTokenFloor, '115792089237316195423570985008687907853269984665640564039457584007913129639935');
  assert.equal((await repoModule.findByWithdrawTxHash(victim, '0xaa', scoped)).id, mine.id);
  // La búsqueda del orquestador es de la persona: la fila ajena no cuenta.
  const lookup = { network: 'arbitrum', walletAddress: '0xwallet', positionIdentifier: '77' };
  assert.equal((await repoModule.findLiveForPosition({ ...lookup, userId: victim }, scoped)).id, mine.id);
  assert.equal((await repoModule.findLiveForPosition({ ...lookup, userId: other }, scoped)).id, foreign.id);

  // Una segunda fase 1 de la misma persona para la misma posición: error con nombre, no un 23505 suelto.
  await assert.rejects(
    repoModule.createRedeploying({ ...record, withdrawTxHashes: ['0xcc'] }, scoped),
    (err) => err.status === 409 && err.code === 'REDEPLOY_ALREADY_LIVE' && err.details?.redeployId === mine.id,
  );

  // El hash del mint se guarda y cuenta como actividad (el plazo corre desde ahí).
  const withMint = await repoModule.setMintTxHash(mine.id, '0xMINT', { now: 5000 }, scoped);
  assert.equal(withMint.mintTxHash, '0xmint');
  assert.equal(withMint.updatedAt, 5000);
  await repoModule.touch(foreign.id, { now: 4000 }, scoped);
  const idle = await repoModule.listLiveIdleBefore(4500, scoped);
  assert.deepEqual(idle.map((r) => r.id), [foreign.id]);

  // Recordatorio: se reserva en la base antes de avisar; uno cada 24 h aunque
  // el servidor se reinicie (la reserva es atómica sobre la fila viva).
  const DAY = 24 * 60 * 60 * 1000;
  const claimed = await repoModule.claimReminder(mine.id, { now: 10 * DAY, minIntervalMs: DAY }, scoped);
  assert.equal(claimed.lastRemindedAt, 10 * DAY);
  assert.equal(await repoModule.claimReminder(mine.id, { now: 11 * DAY - 1, minIntervalMs: DAY }, scoped), null);
  assert.equal((await repoModule.claimReminder(mine.id, { now: 11 * DAY, minIntervalMs: DAY }, scoped)).lastRemindedAt, 11 * DAY);

  // Revisión 2 (n3/n4): qué hace dejar los fondos según quién gestiona el LP, y
  // la comprobación de otra cuenta con filas reales (no solo con un stub).
  const where = { network: 'arbitrum', walletAddress: '0xwallet', positionIdentifier: '77' };
  assert.equal(await repoModule.abandonEffect({ userId: victim, ...where }, scoped), 'none');
  assert.equal(await repoModule.hasOtherOwner({ userId: victim, ...where }, scoped), false);
  await scoped.query(
    `INSERT INTO lp_orchestrators (user_id, name, network, version, wallet_address, token0_address, token1_address,
       token0_symbol, token1_symbol, initial_total_usd, strategy_config_json, accounting_json, created_at, updated_at,
       status, active_position_identifier)
     VALUES ($1, 'o', 'arbitrum', 'v3', '0xWallet', '0x0', '0x1', 'A', 'B', 1, '{}', '{}', 1, 1, 'active', '77')`,
    [other]
  );
  assert.equal(await repoModule.hasOtherOwner({ userId: victim, ...where }, scoped), true);
  assert.equal(await repoModule.hasOtherOwner({ userId: other, ...where }, scoped), false);
  // Orquestador sin protección ligada: no hay hedge que cerrar.
  assert.equal(await repoModule.abandonEffect({ userId: other, ...where }, scoped), 'none');
});

// Revisión 3 (m-B): el piso va en su propia migración. Una base que ya corrió
// el 080 publicado (sin la columna) la recibe con el 081, y 079-081 se pueden
// repetir sin errores.
test('una base que ya corrió el 080 recibe mint_token_floor con el 081, y 079-081 se repiten', { skip }, async (t) => {
  const { Pool } = require('pg');
  const schema = `redeploy_mig_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const scoped = new Pool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  t.after(async () => {
    await scoped.query(`DROP SCHEMA ${schema} CASCADE`);
    await scoped.end();
  });
  const dir = path.join(__dirname, '../src/db/migrations');
  const files = fs.readdirSync(dir).filter((name) => /^\d+_.*\.sql$/.test(name)).sort();
  const run = (f) => scoped.query(fs.readFileSync(path.join(dir, f), 'utf8'));
  const columns = async () => (await scoped.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'lp_redeploys'`, [schema]
  )).rows.map((r) => r.column_name);

  for (const f of files.filter((name) => Number(name.slice(0, 3)) <= 80)) await run(f);
  assert.ok(!(await columns()).includes('mint_token_floor'), 'el 080 publicado no trae la columna');
  const floorMigration = files.find((name) => name.startsWith('081_'));
  assert.ok(floorMigration, 'falta la migración 081');
  for (const f of files.filter((name) => Number(name.slice(0, 3)) > 80)) await run(f);
  assert.ok((await columns()).includes('mint_token_floor'));
  for (const f of files.filter((name) => /^(079|080|081)_/.test(name))) await run(f);
  assert.ok((await columns()).includes('mint_token_floor'));
});

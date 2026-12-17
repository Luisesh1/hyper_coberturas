/**
 * Una wallet, un uso: coberturas o bots, nunca ambos. Hyperliquid mantiene una
 * sola posición por activo, así que mezcladas se cerrarían la una a la otra.
 *
 * El uso va por dirección, no por cuenta: dos cuentas, incluso de usuarios
 * distintos, pueden ser la misma wallet. Se comprueba al crear o activar
 * (`claim`, en la transacción de lo que se crea) y justo antes de firmar cada
 * orden (`assertOrderAllowed`).
 *
 * Si no se puede leer el uso, las coberturas siguen operando y los bots no: una
 * cobertura viva que no puede ajustarse es peor que una comprobación omitida.
 */
const db = require('../../db');
const repository = require('../../repositories/wallet-purposes.repository');
const { loadWalletUsage } = require('./usage');
const logger = require('../logger.service');
const { AppError, ValidationError } = require('../../errors/app-error');

const ORIGINS = Object.freeze(['hedge', 'bot', 'manual']);
const VALID_ADDRESS = /^0x[0-9a-f]{40}$/;
const HEDGE_KINDS = ['hedge', 'protection', 'orchestrator', 'creation'];

// Lo que puede esperar una orden por la base. Para una cobertura, muy poco y
// solo si su wallet aún no se conoce; tras un fallo no vuelve a esperar en un rato.
const limits = { hedgeWaitMs: 250, otherWaitMs: 2_000, hedgeCooldownMs: 5_000, refreshMs: 60_000, emptyCheckMs: 60_000 };

const UNAVAILABLE = 'Esta cuenta no está disponible para ese uso';

/** Último uso leído de la base: { purpose, at }. Solo se guarda lo confirmado. */
const known = new Map();
const pending = new Map();
/** Cuántas veces ha cambiado cada wallet en este proceso: una lectura anterior al último cambio no vale. */
const changes = new Map();
let hedgeCooldownUntil = 0;

const normalizeAddress = (address) => String(address ?? '').trim().toLowerCase();

function unknownPurpose(cause) {
  return new AppError('No se pudo comprobar el uso de la cuenta. Vuelve a intentarlo.', {
    status: 409, code: 'WALLET_PURPOSE_UNKNOWN', cause,
  });
}

function remember(address, purpose) {
  known.set(address, { purpose, at: Date.now() });
  return purpose;
}

/** Una sola consulta a la vez por wallet y tipo: con la base caída no se acumulan. */
function once(key, run) {
  if (!pending.has(key)) {
    const running = run().finally(() => { if (pending.get(key) === running) pending.delete(key); });
    pending.set(key, running);
  }
  return pending.get(key);
}

/** El uso de la wallet acaba de cambiar: olvida lo recordado y descarta las lecturas en curso. */
function markChanged(address) {
  changes.set(address, (changes.get(address) ?? 0) + 1);
  known.delete(address);
  pending.delete(`read:${address}`);
  pending.delete(`hedge:${address}`);
}

/** Recuerda lo que da `read()`; si la wallet cambió mientras tanto, vuelve a leer. */
async function readCurrent(address, read) {
  const version = changes.get(address);
  const purpose = await read();
  return changes.get(address) === version ? remember(address, purpose) : readCurrent(address, read);
}

const readPurpose = (address) => once(`read:${address}`, () => readCurrent(address, () => repository.get(address)));

/** Lee el uso; si no tiene, lo asigna a coberturas: la está usando una. */
const readOrClaimForHedge = (address) => once(`hedge:${address}`, () => readCurrent(address, async () => {
  const current = await repository.get(address);
  if (current) return current;
  const { purpose, created } = await repository.claim(address, 'hedge', Date.now());
  if (created) logger.info('wallet_purpose_claimed', { address, purpose, by: 'order' });
  return purpose;
}));

async function withinLimit(promise, ms) {
  let timer;
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`sin respuesta de la base en ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function isCoolingDown() {
  return Date.now() < hedgeCooldownUntil;
}

async function purposeForHedge(address) {
  const last = known.get(address);
  if (last?.purpose === 'hedge') {
    if (Date.now() - last.at > limits.refreshMs && !isCoolingDown()) {
      readPurpose(address).catch((err) => logger.warn('wallet_purpose_refresh_failed', { address, error: err.message }));
    }
    return 'hedge';
  }
  const reading = readOrClaimForHedge(address);
  try {
    if (isCoolingDown()) throw new Error('la base falló hace un momento');
    return await withinLimit(reading, limits.hedgeWaitMs);
  } catch (err) {
    reading.catch(() => {}); // sigue en segundo plano
    if (!isCoolingDown()) hedgeCooldownUntil = Date.now() + limits.hedgeCooldownMs;
    logger.warn('wallet_purpose_unchecked', { address, lastKnown: last?.purpose ?? null, error: err.message });
    return last?.purpose ?? null;
  }
}

/** Uso leído ahora o, si la base falla, el último confirmado. Sin ninguno, lanza. */
async function confirmedPurpose(address) {
  const reading = readPurpose(address);
  try {
    return await withinLimit(reading, limits.otherWaitMs);
  } catch (err) {
    reading.catch(() => {});
    const last = known.get(address);
    if (!last) throw unknownPurpose(err);
    logger.warn('wallet_purpose_from_memory', { address, purpose: last.purpose, error: err.message });
    return last.purpose;
  }
}

/**
 * Antes de firmar. Lanza si ese origen no puede enviar la orden desde esa wallet.
 * `reducing`: solo cancela o reduce. `signer`: la dirección de la clave que firma.
 */
async function assertOrderAllowed({ address, origin, reducing = false, signer = null }) {
  const wallet = normalizeAddress(address);
  if (origin === 'hedge') {
    // Cerrar, reducir o cancelar no se impide nunca: dejaría la posición sin gestionar.
    if (reducing) return;
    if (await purposeForHedge(wallet) === 'bots') throw new ValidationError(UNAVAILABLE);
    return;
  }
  if (origin === 'bot') {
    if (await confirmedPurpose(wallet) !== 'bots') throw new ValidationError(UNAVAILABLE);
    // Con la clave principal de otra wallet, la orden se ejecutaría en esa otra.
    const signerWallet = normalizeAddress(signer);
    if (signerWallet && signerWallet !== wallet && await confirmedPurpose(signerWallet) === 'hedge') {
      throw new ValidationError(UNAVAILABLE);
    }
    return;
  }
  if (origin !== 'manual') throw new Error(`Origen de orden desconocido: ${origin}`);
  if (!reducing && await confirmedPurpose(wallet) === 'bots') {
    throw new ValidationError('Esta cuenta es para bots: a mano solo se pueden cerrar o reducir posiciones y cancelar órdenes');
  }
}

// ── Asignar y liberar ────────────────────────────────────────────────────────

/** La fila de la cuenta, bloqueada: su dirección no puede cambiar hasta que acabe la transacción. */
async function lockAccount(client, userId, accountId, mode = 'SHARE') {
  const { rows } = await client.query(
    `SELECT id, address FROM hyperliquid_accounts WHERE user_id = $1 AND id = $2 FOR ${mode}`,
    [userId, accountId]
  );
  if (!rows[0]) throw new ValidationError('Cuenta de Hyperliquid no encontrada');
  return { id: rows[0].id, address: normalizeAddress(rows[0].address) };
}

async function accountAddress(userId, accountId) {
  const { rows } = await db.query('SELECT address FROM hyperliquid_accounts WHERE user_id = $1 AND id = $2', [userId, accountId]);
  if (!rows[0]) throw new ValidationError('Cuenta de Hyperliquid no encontrada');
  return normalizeAddress(rows[0].address);
}

/** Comprueba en Hyperliquid que no hay posiciones ni órdenes. Si no se puede saber, lanza. */
async function assertEmptyWallet(address, hl = null) {
  let positions;
  let orders;
  try {
    const client = hl || new (require('../hyperliquid.service'))({ address });
    const [state, openOrders] = await Promise.all([client.getClearinghouseState(address), client.getOpenOrders(address)]);
    if (!Array.isArray(state?.assetPositions) || !Array.isArray(openOrders)) throw new Error('respuesta no reconocida');
    // Un tamaño ilegible cuenta como posición.
    positions = state.assetPositions.filter((item) => Number(item?.position?.szi) !== 0);
    orders = openOrders;
  } catch (err) {
    logger.warn('wallet_empty_check_failed', { address, error: err.message });
    throw new AppError('No se pudo comprobar en Hyperliquid que la cuenta no tiene posiciones ni órdenes abiertas. Vuelve a intentarlo.', {
      status: 409, code: 'WALLET_UNCHECKED', cause: err,
    });
  }
  if (positions.length || orders.length) {
    throw new ValidationError('Para asignar o cambiar el uso de la cuenta no puede haber posiciones ni órdenes abiertas en ella. Ciérralas antes.');
  }
}

/**
 * Lo que `claim` necesita del exchange, consultado antes de abrir la transacción
 * para no retener candados mientras responde. Pasa el resultado como `empty`.
 */
async function prepareClaim({ userId, accountId, address = null, purpose, hl = null }) {
  if (purpose !== 'bots') return null;
  const wallet = address ? normalizeAddress(address) : await accountAddress(userId, accountId);
  const current = await repository.get(wallet);
  if (current === purpose) return null;
  if (current) throw new ValidationError(UNAVAILABLE);
  await assertEmptyWallet(wallet, hl);
  return { address: wallet, at: Date.now() };
}

const isFreshCheck = (empty, address) => empty?.address === address && Date.now() - empty.at < limits.emptyCheckMs;

/**
 * Reserva la wallet de una cuenta para un uso, o falla si ya tiene el otro.
 * `client` ha de estar en la transacción que crea o activa lo que la usa: si se
 * deshace, la reserva también.
 */
async function claim(client, { userId, accountId, purpose, hl = null, empty = null }) {
  const { address } = await lockAccount(client, userId, accountId);
  if (!VALID_ADDRESS.test(address)) {
    if (purpose === 'bots') throw new ValidationError(UNAVAILABLE);
    logger.warn('wallet_purpose_invalid_address', { accountId });
    return;
  }
  if (purpose === 'bots' && !isFreshCheck(empty, address) && await repository.get(address, client) === null) {
    await assertEmptyWallet(address, hl);
  }
  const { purpose: current, created } = await repository.claim(address, purpose, Date.now(), client);
  if (current !== purpose) throw new ValidationError(UNAVAILABLE);
  if (!created) return;
  // Lo recordado deja de valer; si la transacción se deshace, se volverá a leer.
  markChanged(address);
  if (purpose === 'bots' && (await liveUses(client, { address })).some(({ kind }) => HEDGE_KINDS.includes(kind))) {
    throw new ValidationError(UNAVAILABLE);
  }
}

/** Falla si la cuenta no es del usuario. */
async function assertOwnAccount(client, { userId, accountId }) {
  await lockAccount(client, userId, accountId);
}

/** Reserva la wallet y, en la misma transacción, ejecuta `write(client)`. */
async function withClaim({ userId, accountId, purpose, hl = null }, write) {
  const empty = await prepareClaim({ userId, accountId, purpose, hl });
  return db.transaction(async (client) => {
    await claim(client, { userId, accountId, purpose, hl, empty });
    return write(client);
  });
}

/** Coberturas, protecciones, orquestadores, creaciones y bots vivos de una wallet o de una cuenta. */
async function liveUses(client, { address = null, userId = null, accountId = null }) {
  const groups = await loadWalletUsage(client);
  if (address) return groups.find((group) => group.group === 'wallet' && group.address === address)?.items ?? [];
  return groups
    .filter(({ group }) => group === 'wallet' || group === 'invalid_address')
    .flatMap(({ items }) => items)
    .filter((item) => item.accountRef === accountId && item.userId === userId);
}

/** Bloquea la cuenta y falla con `message` si algo vivo la usa. Para cambiar su dirección o borrarla. */
async function assertAccountUnused(client, { userId, accountId, message }) {
  await lockAccount(client, userId, accountId, 'UPDATE');
  if ((await liveUses(client, { userId, accountId })).length) throw new ValidationError(message);
}

async function releaseAddress(client, address, userId) {
  await repository.lock(address, client);
  const uses = await liveUses(client, { address });
  if (uses.some((use) => use.userId === userId)) {
    throw new ValidationError('No se puede cambiar el uso de una cuenta con coberturas, protecciones, orquestadores o bots sin archivar');
  }
  if (uses.length) throw new ValidationError(UNAVAILABLE);
  await repository.remove(address, client);
}

/**
 * Deja la wallet sin asignar. Solo si nada vivo la usa, de ningún usuario, y en
 * Hyperliquid no hay posiciones ni órdenes; si no se puede comprobar, no se libera.
 */
async function release(userId, accountId, { hl = null } = {}) {
  const address = await accountAddress(userId, accountId);
  if (await repository.get(address) === null) return;
  await assertEmptyWallet(address, hl);
  await db.transaction(async (client) => {
    const account = await lockAccount(client, userId, accountId);
    if (account.address !== address) throw new AppError('La cuenta cambió mientras se comprobaba. Vuelve a intentarlo.', { status: 409, code: 'ACCOUNT_CHANGED' });
    await releaseAddress(client, address, userId);
  });
  markChanged(address);
}

/**
 * Tras borrar una cuenta o cambiar su dirección: si nadie más tiene esa wallet,
 * queda libre. Nunca lanza: si no se puede comprobar, sigue reservada, y quien
 * vuelva a añadirla podrá liberarla.
 */
async function releaseIfOrphan(address, { hl = null } = {}) {
  const wallet = normalizeAddress(address);
  try {
    const isShared = async (executor) => (await executor.query(
      'SELECT 1 FROM hyperliquid_accounts WHERE lower(btrim(address)) = $1 LIMIT 1', [wallet]
    )).rows.length > 0;
    if (await repository.get(wallet) === null || await isShared(db)) return;
    await assertEmptyWallet(wallet, hl);
    await db.transaction(async (client) => {
      // Primero el candado: si la están volviendo a añadir, se espera y se ve su cuenta.
      await repository.lock(wallet, client);
      if (!(await isShared(client))) await releaseAddress(client, wallet, null);
    });
    markChanged(wallet);
  } catch (err) {
    logger.warn('wallet_purpose_kept', { address: wallet, error: err.message });
  }
}

/**
 * Una wallet de bots con coberturas vivas y sin bots pasa a coberturas, aunque
 * tenga posiciones u órdenes: son de ellas. Devuelve si ha quedado para
 * coberturas, también si alguien acababa de corregirla.
 */
async function correctToHedge(userId, accountId) {
  const result = await db.transaction(async (client) => {
    const { address } = await lockAccount(client, userId, accountId);
    const current = await repository.lock(address, client);
    if (current === 'hedge') return { address, corrected: false };
    if (current !== 'bots') return null;
    const kinds = (await liveUses(client, { address })).map(({ kind }) => kind);
    if (kinds.includes('bot') || !kinds.some((kind) => HEDGE_KINDS.includes(kind))) return null;
    await repository.reassign(address, 'hedge', Date.now(), client);
    return { address, corrected: true };
  });
  if (!result) return false;
  markChanged(result.address);
  if (result.corrected) logger.warn('wallet_purpose_corrected', { address: result.address, by: 'user' });
  return true;
}

/** Cambia el uso elegido por el usuario: 'hedge', 'bots' o null (sin asignar). */
async function setPurpose(userId, accountId, purpose) {
  const address = await accountAddress(userId, accountId);
  if (await repository.get(address) === purpose) return;
  if (purpose === 'hedge' && await correctToHedge(userId, accountId)) return;
  await release(userId, accountId);
  if (purpose) await withClaim({ userId, accountId, purpose }, async () => {});
}

async function isReservedForOther(address, purpose) {
  const current = await repository.get(normalizeAddress(address));
  return current !== null && current !== purpose;
}

/** Si consta ahora mismo que la wallet es de bots. Si no se puede leer, false: no es motivo para impedir un cierre. */
async function isConfirmedForBots(address) {
  const reading = readPurpose(normalizeAddress(address));
  try {
    return await withinLimit(reading, limits.otherWaitMs) === 'bots';
  } catch (err) {
    reading.catch(() => {});
    logger.warn('wallet_purpose_unchecked', { address, error: err.message });
    return false;
  }
}

/** Añade `purpose` ('hedge', 'bots' o null) a cada cuenta. */
async function attachPurposes(accounts) {
  const purposes = await repository.listByAddresses(accounts.map(({ address }) => normalizeAddress(address)));
  return accounts.map((account) => ({ ...account, purpose: purposes.get(normalizeAddress(account.address)) ?? null }));
}

/** Para tests: olvida lo recordado. */
function forgetAll() {
  known.clear();
  pending.clear();
  changes.clear();
  hedgeCooldownUntil = 0;
}

module.exports = {
  ORIGINS,
  UNAVAILABLE,
  assertAccountUnused,
  assertOrderAllowed,
  assertOwnAccount,
  attachPurposes,
  claim,
  forgetAll,
  isConfirmedForBots,
  isReservedForOther,
  limits,
  prepareClaim,
  release,
  releaseIfOrphan,
  setPurpose,
  withClaim,
};

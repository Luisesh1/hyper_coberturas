/** Uso reservado de cada wallet, por dirección en minúsculas. Sin fila: sin asignar. */
const db = require('../db');

const exec = (executor) => executor || db;

async function get(address, executor) {
  const { rows } = await exec(executor).query('SELECT purpose FROM wallet_purposes WHERE address = $1', [address]);
  return rows[0]?.purpose ?? null;
}

/** Map de dirección a uso; las que no están asignadas no aparecen. */
async function listByAddresses(addresses, executor) {
  const { rows } = await exec(executor).query(
    'SELECT address, purpose FROM wallet_purposes WHERE address = ANY($1)',
    [addresses]
  );
  return new Map(rows.map(({ address, purpose }) => [address, purpose]));
}

/**
 * Asigna el uso si no tenía y devuelve el que queda. La fila se bloquea siempre:
 * hasta que acabe la transacción, nadie más puede asignarla ni liberarla.
 */
async function claim(address, purpose, now, executor) {
  const { rows } = await exec(executor).query(
    `INSERT INTO wallet_purposes (address, purpose, assigned_at) VALUES ($1, $2, $3)
     ON CONFLICT (address) DO UPDATE SET purpose = wallet_purposes.purpose
     RETURNING purpose, xmax = 0 AS created`,
    [address, purpose, now]
  );
  return rows[0];
}

/** Bloquea la fila hasta que acabe la transacción de `client`. */
async function lock(address, client) {
  const { rows } = await client.query('SELECT purpose FROM wallet_purposes WHERE address = $1 FOR UPDATE', [address]);
  return rows[0]?.purpose ?? null;
}

/** Cambia el uso de una wallet ya asignada y bloqueada. */
async function reassign(address, purpose, now, client) {
  await client.query('UPDATE wallet_purposes SET purpose = $2, assigned_at = $3 WHERE address = $1', [address, purpose, now]);
}

async function remove(address, executor) {
  await exec(executor).query('DELETE FROM wallet_purposes WHERE address = $1', [address]);
}

async function listPendingNotices() {
  const { rows } = await db.query(
    'SELECT id, user_id, message FROM wallet_purpose_notices WHERE sent_at IS NULL AND user_id IS NOT NULL ORDER BY id'
  );
  return rows;
}

/** Lo da por enviado; false si otro proceso se adelantó. */
async function takeNotice(id, now) {
  const { rowCount } = await db.query(
    'UPDATE wallet_purpose_notices SET sent_at = $2 WHERE id = $1 AND sent_at IS NULL',
    [id, now]
  );
  return rowCount === 1;
}

async function returnNotice(id) {
  await db.query('UPDATE wallet_purpose_notices SET sent_at = NULL WHERE id = $1', [id]);
}

module.exports = { claim, get, listByAddresses, listPendingNotices, lock, reassign, remove, returnNotice, takeNotice };

/**
 * Valores de los requisitos para pasar a real y límite de sombras activas
 * (tabla lab_policy, migración 071). Los lee cualquiera; los cambia solo un
 * superuser, y cada cambio queda en lab_policy_changes con quién, antes y después.
 * La pantalla de Ajustes llega en la tarea 6.
 */
const { z } = require('zod');
const db = require('../../db');
const { parse } = require('../../schemas/lab.schema');
const { ForbiddenError } = require('../../errors/app-error');

// Campo de la API → columna, con sus límites (los mismos CHECK de la migración).
const FIELDS = {
  backtestMinTrades: { column: 'backtest_min_trades', min: 1, max: 10_000 },
  backtestReservedPct: { column: 'backtest_reserved_pct', min: 10, max: 30 },
  shadowMinDays: { column: 'shadow_min_days', min: 1, max: 365 },
  shadowMinClosedOperations: { column: 'shadow_min_closed_trades', min: 1, max: 10_000 },
  maxActiveShadows: { column: 'max_active_shadows', min: 1, max: 50 },
};

const integer = ({ min, max }) => {
  const message = `debe ser un entero entre ${min} y ${max}`;
  return z.number({ error: message }).int(message).min(min, message).max(max, message).optional();
};
const updateSchema = z.strictObject(Object.fromEntries(Object.entries(FIELDS).map(([name, limits]) => [name, integer(limits)])))
  .refine((value) => Object.keys(value).length > 0, 'indica al menos un valor');

function mapPolicy(row) {
  return {
    ...Object.fromEntries(Object.entries(FIELDS).map(([name, { column }]) => [name, row[column]])),
    updatedAt: row.updated_at == null ? null : Number(row.updated_at),
    updatedByUserId: row.updated_by_user_id ?? null,
  };
}

async function getPolicy(executor = db) {
  const { rows } = await executor.query('SELECT * FROM lab_policy WHERE id = 1');
  return mapPolicy(rows[0]);
}

/** `actor`: { userId, role }, el de la sesión. ForbiddenError si no es superuser. */
async function updatePolicy(actor, changes, { now = Date.now() } = {}) {
  if (actor?.role !== 'superuser') throw new ForbiddenError('Solo un superusuario puede cambiar los requisitos para operar en real');
  const values = parse(updateSchema, changes);
  return db.transaction(async (client) => {
    const { rows: [current] } = await client.query('SELECT * FROM lab_policy WHERE id = 1 FOR UPDATE');
    const before = mapPolicy(current);
    const names = Object.keys(values);
    const sets = names.map((name, index) => `${FIELDS[name].column} = $${index + 3}`);
    const { rows: [row] } = await client.query(
      `UPDATE lab_policy SET ${sets.join(', ')}, updated_at = $1, updated_by_user_id = $2 WHERE id = 1 RETURNING *`,
      [now, actor.userId, ...names.map((name) => values[name])]
    );
    const after = mapPolicy(row);
    const { rowCount } = await client.query(
      `INSERT INTO lab_policy_changes (user_id, actor_user_id, actor_username, before_json, after_json, created_at)
       SELECT u.id, u.id, u.username, $2, $3, $4 FROM users u WHERE u.id = $1`,
      [actor.userId, before, after, now]
    );
    // Sin constancia de quién, no se cambia (se deshace la transacción).
    if (rowCount !== 1) throw new ForbiddenError('Solo un superusuario puede cambiar los requisitos para operar en real');
    return after;
  });
}

module.exports = { getPolicy, updatePolicy };

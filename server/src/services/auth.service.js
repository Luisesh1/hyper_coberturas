/**
 * auth.service.js
 *
 * Autenticación y gestión de usuarios.
 * - login(): verifica credenciales y devuelve JWT
 * - createUser(): crea nuevo usuario (solo superuser)
 * - updateUser(): actualiza datos de usuario
 * - setActive(): activa/desactiva usuario
 * - listUsers(): lista todos los usuarios
 * - getUserById(): obtiene usuario por ID
 */

const { EventEmitter } = require('node:events');
const bcrypt = require('bcryptjs');
const jwt    = require('jsonwebtoken');
const db     = require('../db');
const config = require('../config');
const agentOauthRepository = require('../repositories/agent-oauth.repository');
const {
  AuthError,
  NotFoundError,
  ValidationError,
} = require('../errors/app-error');

const SALT_ROUNDS = config.auth.saltRounds;

// Las conexiones en tiempo real escuchan aquí para cerrarse con las sesiones.
const sessions = new EventEmitter();

/** `tv`: la versión de las sesiones de la persona. Un token sin ella es de antes y vale como 0. */
function signToken(user) {
  return jwt.sign(
    { userId: user.id, username: user.username, name: user.name, role: user.role, tv: user.token_version ?? 0 },
    config.jwt.secret,
    { expiresIn: config.jwt.expiresIn }
  );
}

function rowToUser(row) {
  return {
    id:        row.id,
    userId:    row.id,
    username:  row.username,
    name:      row.name,
    role:      row.role,
    active:    row.active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getActiveUserRow(id) {
  const { rows } = await db.query(
    'SELECT * FROM users WHERE id = $1',
    [id]
  );
  const user = rows[0];
  return user?.active ? user : null;
}

async function getActiveUserById(id) {
  const row = await getActiveUserRow(id);
  return row ? rowToUser(row) : null;
}

async function validateSessionToken(token) {
  let decoded;
  try {
    decoded = jwt.verify(token, config.jwt.secret);
  } catch {
    throw new AuthError('Token inválido o expirado');
  }

  const user = await getActiveUserRow(decoded.userId);
  if (!user || (decoded.tv ?? 0) !== (user.token_version ?? 0)) {
    throw new AuthError('Sesión inválida');
  }

  return rowToUser(user);
}

async function login(username, password) {
  const { rows } = await db.query(
    'SELECT * FROM users WHERE username = $1',
    [username]
  );
  const user = rows[0];

  if (!user || !user.active) {
    throw new AuthError('Credenciales inválidas');
  }

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    throw new AuthError('Credenciales inválidas');
  }

  const token = signToken(user);
  return { token, user: rowToUser(user) };
}

/**
 * Si `password` es la contraseña de la persona `userId` (activa). Para volver a pedirla
 * antes de lo que compromete dinero real (middleware/confirm-password.js). Ni la
 * contraseña ni el resultado se anotan.
 */
async function confirmPassword(userId, password) {
  if (typeof password !== 'string' || !password) return false;
  const user = await getActiveUserRow(userId);
  if (!user?.password_hash) return false;
  return bcrypt.compare(password, user.password_hash);
}

async function createUser({ username, password, name, role = 'user' }) {
  if (!username || !password || !name) {
    throw new ValidationError('username, password y name son requeridos');
  }
  if (!['user', 'superuser'].includes(role)) {
    throw new ValidationError('role debe ser user o superuser');
  }

  const now  = Date.now();
  const hash = await bcrypt.hash(password, SALT_ROUNDS);

  try {
    const { rows } = await db.query(
      `INSERT INTO users (username, password_hash, name, role, active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, true, $5, $5) RETURNING *`,
      [username.trim(), hash, name.trim(), role, now]
    );
    return rowToUser(rows[0]);
  } catch (err) {
    if (err.code === '23505') { // unique violation
      throw new ValidationError('El nombre de usuario ya existe');
    }
    throw err;
  }
}

/**
 * Aplica `sql` a la persona. Con `reason`, cierra también sus sesiones web (sube
 * token_version) y desconecta sus agentes, en la misma transacción: quien entró con la
 * contraseña anterior no conserva el acceso.
 */
async function changeUser(id, sql, values, reason) {
  const row = await db.transaction(async (client) => {
    const { rows } = await client.query(sql, values);
    if (!rows[0] || !reason) return rows[0];
    await client.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [id]);
    await agentOauthRepository.revokeUserGrants(client, id, reason, Date.now());
    return rows[0];
  });
  if (!row) throw new NotFoundError('Usuario no encontrado');
  if (reason) sessions.emit('revoked', id);
  return rowToUser(row);
}

/** Una sesión nueva para quien acaba de cambiar su contraseña: la suya se cerró con las demás. */
async function issueSession(id) {
  const row = await getActiveUserRow(id);
  if (!row) throw new AuthError('Sesión inválida');
  return signToken(row);
}

/** `listener(userId)` cada vez que se cierran las sesiones de alguien. Devuelve cómo dejar de escuchar. */
function onSessionsRevoked(listener) {
  sessions.on('revoked', listener);
  return () => sessions.off('revoked', listener);
}

async function updateUser(id, { name, password, username }) {
  const now = Date.now();
  const updates = [];
  const values  = [];

  if (name !== undefined) {
    values.push(name.trim());
    updates.push(`name = $${values.length}`);
  }
  if (username !== undefined) {
    values.push(username.trim());
    updates.push(`username = $${values.length}`);
  }
  if (password !== undefined) {
    const hash = await bcrypt.hash(password, SALT_ROUNDS);
    values.push(hash);
    updates.push(`password_hash = $${values.length}`);
  }

  if (updates.length === 0) {
    throw new ValidationError('No hay campos para actualizar');
  }

  values.push(now);
  updates.push(`updated_at = $${values.length}`);

  values.push(id);
  return changeUser(id, `UPDATE users SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING *`, values, password !== undefined && 'password_changed');
}

async function setActive(id, active) {
  return changeUser(id, 'UPDATE users SET active = $1, updated_at = $2 WHERE id = $3 RETURNING *', [active, Date.now(), id], !active && 'user_deactivated');
}

async function setRole(id, role) {
  if (!['user', 'superuser'].includes(role)) {
    throw new ValidationError('role debe ser user o superuser');
  }
  const { rows } = await db.query(
    `UPDATE users SET role = $1, updated_at = $2 WHERE id = $3 RETURNING *`,
    [role, Date.now(), id]
  );
  if (!rows[0]) throw new NotFoundError('Usuario no encontrado');
  return rowToUser(rows[0]);
}

async function listUsers() {
  const { rows } = await db.query(
    'SELECT * FROM users ORDER BY id ASC'
  );
  return rows.map(rowToUser);
}

async function getUserById(id) {
  const { rows } = await db.query('SELECT * FROM users WHERE id = $1', [id]);
  if (!rows[0]) throw new NotFoundError('Usuario no encontrado');
  return rowToUser(rows[0]);
}

module.exports = {
  issueSession,
  onSessionsRevoked,
  login,
  confirmPassword,
  createUser,
  updateUser,
  setActive,
  setRole,
  listUsers,
  getUserById,
  getActiveUserById,
  validateSessionToken,
};

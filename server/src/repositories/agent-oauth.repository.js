const db = require('../db');

/**
 * Aplicaciones, códigos, concesiones y tokens de los agentes. Las funciones con
 * `client` van dentro de la transacción de quien llama. Orden de candados: la persona,
 * el código o el token, y la concesión.
 */

async function insertClient({ id, name, redirectUris, now }) {
  await db.query('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ($1, $2, $3, $4)', [id, name, redirectUris, now]);
}

const UNUSED = 'NOT EXISTS (SELECT 1 FROM agent_grants g WHERE g.client_id = c.id) AND NOT EXISTS (SELECT 1 FROM oauth_codes o WHERE o.client_id = c.id)';

/** Cuántas aplicaciones registradas no han llegado a usarse. */
async function countUnusedClients() {
  return (await db.query(`SELECT count(*)::int AS n FROM oauth_clients c WHERE ${UNUSED}`)).rows[0].n;
}

/** Las registradas antes de `before` sin usar, salvo si alguien empezó a conectarlas después. */
async function deleteUnusedClients(before) {
  await db.query(
    `DELETE FROM oauth_clients c WHERE created_at < $1 AND (last_authorize_at IS NULL OR last_authorize_at < $1) AND ${UNUSED}`,
    [before]
  );
}

async function touchClient(id, now) {
  await db.query('UPDATE oauth_clients SET last_authorize_at = $2 WHERE id = $1', [id, now]);
}

async function getClient(id) {
  const { rows } = await db.query('SELECT id, name, redirect_uris FROM oauth_clients WHERE id = $1', [id]);
  return rows[0] ? { id: rows[0].id, name: rows[0].name, redirectUris: rows[0].redirect_uris } : null;
}

async function insertCode(code) {
  await db.query(
    `INSERT INTO oauth_codes (code_hash, consent_hash, client_id, user_id, redirect_uri, code_challenge, scopes, resource, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [code.codeHash, code.consentHash, code.clientId, code.userId, code.redirectUri, code.codeChallenge, code.scopes, code.resource, code.now, code.expiresAt]
  );
}

/**
 * El código, bloqueado: dos canjes a la vez se turnan y el segundo ve la concesión del
 * primero. Antes, la persona: así no nace una conexión mientras le cambian la contraseña,
 * ni dos de la misma aplicación a la vez.
 */
async function lockCode(client, codeHash) {
  await client.query('SELECT id FROM users WHERE id = (SELECT user_id FROM oauth_codes WHERE code_hash = $1) FOR NO KEY UPDATE', [codeHash]);
  const { rows } = await client.query(
    `SELECT c.*, u.active AS user_active, a.name AS client_name
       FROM oauth_codes c JOIN users u ON u.id = c.user_id JOIN oauth_clients a ON a.id = c.client_id
      WHERE c.code_hash = $1 FOR UPDATE OF c`,
    [codeHash]
  );
  const row = rows[0];
  return row ? {
    clientId: row.client_id,
    clientName: row.client_name,
    userId: row.user_id,
    userActive: row.user_active,
    redirectUri: row.redirect_uri,
    codeChallenge: row.code_challenge,
    scopes: row.scopes,
    resource: row.resource,
    expiresAt: Number(row.expires_at),
    grantId: row.grant_id,
  } : null;
}

/** Crea la concesión de un código y lo deja usado. */
async function createGrantFromCode(client, codeHash, code, now) {
  const { rows } = await client.query(
    `INSERT INTO agent_grants (user_id, client_id, client_name, redirect_uri, scopes, resource, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [code.userId, code.clientId, code.clientName, code.redirectUri, code.scopes, code.resource, now]
  );
  await client.query('UPDATE oauth_codes SET grant_id = $2 WHERE code_hash = $1', [codeHash, rows[0].id]);
  return rows[0].id;
}

/** Conexiones vivas de esa persona con esa aplicación: [{ id, redirectUri }]. */
async function listLiveGrants(client, { userId, clientId }) {
  const { rows } = await client.query(
    'SELECT id, redirect_uri FROM agent_grants WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL', [userId, clientId]
  );
  return rows.map((row) => ({ id: row.id, redirectUri: row.redirect_uri }));
}

/** Renovaciones hechas con esa conexión desde `since`. */
async function countRefreshes(client, grantId, since) {
  const { rows } = await client.query('SELECT count(*)::int AS n FROM agent_tokens WHERE grant_id = $1 AND used_at > $2', [grantId, since]);
  return rows[0].n;
}

async function insertToken(client, { hash, grantId, kind, scopes, now, expiresAt }) {
  await client.query(
    'INSERT INTO agent_tokens (token_hash, grant_id, kind, scopes, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [hash, grantId, kind, scopes, now, expiresAt]
  );
}

const SELECT_TOKEN = `
  SELECT t.kind, t.scopes, t.expires_at, t.used_at, g.id AS grant_id, g.user_id, g.client_id, g.client_name,
         g.redirect_uri, g.resource, g.last_used_at, (g.revoked_at IS NULL AND u.active) AS alive
    FROM agent_tokens t JOIN agent_grants g ON g.id = t.grant_id JOIN users u ON u.id = g.user_id
   WHERE t.token_hash = $1`;

function mapToken(row) {
  return row ? {
    kind: row.kind,
    scopes: row.scopes,
    expiresAt: Number(row.expires_at),
    used: row.used_at !== null,
    grantId: row.grant_id,
    userId: row.user_id,
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUri: row.redirect_uri,
    resource: row.resource,
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
    // Concesión sin revocar y persona activa, leído ahora.
    alive: row.alive === true,
  } : null;
}

async function getToken(hash) {
  return mapToken((await db.query(SELECT_TOKEN, [hash])).rows[0]);
}

/** Como getToken, bloqueado: dos renovaciones a la vez se turnan. */
async function lockToken(client, hash) {
  return mapToken((await client.query(`${SELECT_TOKEN} FOR UPDATE OF t`, [hash])).rows[0]);
}

async function markTokenUsed(client, hash, now) {
  await client.query('UPDATE agent_tokens SET used_at = $2 WHERE token_hash = $1', [hash, now]);
}

async function touchGrant(grantId, now) {
  await db.query('UPDATE agent_grants SET last_used_at = GREATEST(last_used_at, $2) WHERE id = $1', [grantId, now]);
}

async function revokeGrant(client, grantId, reason, now) {
  await client.query(
    'UPDATE agent_grants SET revoked_at = $3, revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL',
    [grantId, reason, now]
  );
}

/**
 * Desconecta todos los agentes de la persona, también los que tenían un código aprobado
 * sin canjear. Va en la transacción que cambia a la persona, después de cambiarla.
 */
async function revokeUserGrants(client, userId, reason, now) {
  await client.query('UPDATE oauth_codes SET expires_at = $2 WHERE user_id = $1 AND grant_id IS NULL AND expires_at > $2', [userId, now]);
  await client.query('UPDATE agent_grants SET revoked_at = $3, revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL', [userId, reason, now]);
}

/**
 * Emergencia: desconecta todos los agentes de todas las personas, también los códigos
 * aprobados sin canjear. Los códigos van primero: un canje a medias los tiene
 * bloqueados, así que se espera a que acabe y su concesión cae con las demás.
 * Devuelve cuántas conexiones vivas había.
 */
/** Para la emergencia, antes de aplicarla: conexiones vivas y códigos aprobados sin canjear. */
async function countLive(now) {
  const { rows } = await db.query(
    `SELECT (SELECT count(*)::int FROM agent_grants WHERE revoked_at IS NULL) AS grants,
            (SELECT count(*)::int FROM oauth_codes WHERE grant_id IS NULL AND expires_at > $1) AS codes`,
    [now]
  );
  return rows[0];
}

async function revokeAllGrants(client, now) {
  await client.query('UPDATE oauth_codes SET expires_at = $1 WHERE grant_id IS NULL AND expires_at > $1', [now]);
  const { rowCount } = await client.query("UPDATE agent_grants SET revoked_at = $1, revoked_reason = 'emergency' WHERE revoked_at IS NULL", [now]);
  return rowCount;
}

/** false si no es suya, no existe o ya estaba revocada. */
async function revokeOwnGrant(userId, grantId, now) {
  const { rowCount } = await db.query(
    "UPDATE agent_grants SET revoked_at = $3, revoked_reason = 'user' WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL",
    [userId, grantId, now]
  );
  return rowCount > 0;
}

/** Las que todavía pueden entrar: sin revocar y con una renovación por usar. */
async function listGrants(userId, now) {
  const { rows } = await db.query(
    `SELECT id, client_name, redirect_uri, scopes, created_at, last_used_at FROM agent_grants g
      WHERE user_id = $1 AND revoked_at IS NULL AND EXISTS (
        SELECT 1 FROM agent_tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.used_at IS NULL AND t.expires_at > $2)
      ORDER BY id DESC`,
    [userId, now]
  );
  return rows.map((row) => ({
    id: row.id,
    clientName: row.client_name,
    redirectUri: row.redirect_uri,
    scopes: row.scopes,
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
  }));
}

/**
 * Borra códigos y tokens caducados antes de `expiredBefore`, aplicaciones sin usar
 * creadas antes de `unusedBefore` y el registro de los agentes anterior a `auditBefore`.
 */
async function purge({ expiredBefore, unusedBefore, auditBefore }) {
  await db.query('DELETE FROM oauth_codes WHERE expires_at < $1', [expiredBefore]);
  await db.query('DELETE FROM agent_tokens WHERE expires_at < $1', [expiredBefore]);
  await db.query('DELETE FROM mcp_audit_log WHERE created_at < $1', [auditBefore]);
  await deleteUnusedClients(unusedBefore);
}

module.exports = {
  countLive, countRefreshes, countUnusedClients, createGrantFromCode, deleteUnusedClients, getClient, getToken, insertClient, insertCode, insertToken,
  listGrants, listLiveGrants, lockCode, lockToken, markTokenUsed, purge, revokeAllGrants, revokeGrant, revokeOwnGrant, revokeUserGrants, touchClient, touchGrant,
};

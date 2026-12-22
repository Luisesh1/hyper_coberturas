/** Órdenes y ejecuciones de los bots. Siempre por `user_id`, que pone el servidor. */
const db = require('../db');

const FILL_COLUMNS = `f.tid, f.oid, f.time, f.asset, f.side, f.price, f.size, f.fee, f.closed_pnl,
                      f.start_position, f.role, f.candle_time`;

/** Los decimales siguen en texto: ver lab/fill-math.js. */
function mapFill(row) {
  return {
    tid: Number(row.tid),
    oid: Number(row.oid),
    time: Number(row.time),
    asset: row.asset,
    side: row.side,
    price: row.price,
    size: row.size,
    fee: row.fee,
    closedPnl: row.closed_pnl,
    startPosition: row.start_position,
    role: row.role,
    candleTime: row.candle_time == null ? null : Number(row.candle_time),
  };
}

/** La cuenta es de ese usuario, su wallet es de bots y ninguna otra cuenta, de nadie, es la misma wallet. */
async function isExclusiveBotWallet(userId, accountId) {
  const { rows } = await db.query(
    `SELECT 1
       FROM hyperliquid_accounts a
       JOIN wallet_purposes p ON p.address = lower(btrim(a.address)) AND p.purpose = 'bots'
      WHERE a.user_id = $1 AND a.id = $2
        AND NOT EXISTS (SELECT 1 FROM hyperliquid_accounts other
                         WHERE other.id <> a.id AND lower(btrim(other.address)) = lower(btrim(a.address)))`,
    [userId, accountId]
  );
  return rows.length > 0;
}

/**
 * Guarda una orden, o completa su `oid` si ya estaba. Si algún fill suyo entró
 * antes como `manual`, recupera su papel; devuelve si había alguno.
 */
async function saveOrder({ userId, botId, accountId, asset, role, cloid = null, oid = null, candleTime = null, createdAt }) {
  const onConflict = cloid
    ? '(bot_instance_id, cloid) DO UPDATE SET oid = COALESCE(bot_orders.oid, EXCLUDED.oid)'
    : '(bot_instance_id, oid) DO NOTHING';
  await db.query(
    // La versión es la que tiene el bot al enviarla: la gráfica etiqueta así cada operación.
    `INSERT INTO bot_orders (bot_instance_id, user_id, hyperliquid_account_id, asset, cloid, oid, role, candle_time, created_at, strategy_version_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
             (SELECT b.strategy_version_id FROM bot_instances b WHERE b.id = $1 AND b.user_id = $2))
     ON CONFLICT ${onConflict}`,
    [botId, userId, accountId, asset, cloid, oid, role, candleTime, createdAt]
  );
  if (!oid) return false;
  const { rowCount } = await db.query(
    `UPDATE bot_fills SET role = $4, candle_time = $5
      WHERE user_id = $1 AND bot_instance_id = $2 AND oid = $3 AND role = 'manual'`,
    [userId, botId, oid, role, candleTime]
  );
  return rowCount > 0;
}

/** Una orden que no llegó a existir en el exchange. Si ya se conoce su `oid`, no la toca. */
async function removeUnsentOrder(userId, botId, cloid) {
  await db.query(
    'DELETE FROM bot_orders WHERE user_id = $1 AND bot_instance_id = $2 AND cloid = $3 AND oid IS NULL',
    [userId, botId, cloid]
  );
}

/** Las órdenes a las que pertenecen esos `oid` de fills, sea el suyo o aquel con el que se ejecutó. */
async function listOrdersByOid(userId, accountId, oids) {
  const { rows } = await db.query(
    `SELECT bot_instance_id, oid, role, candle_time FROM bot_orders
      WHERE user_id = $1 AND hyperliquid_account_id = $2 AND oid = ANY($3::bigint[])
     UNION ALL
     SELECT bot_instance_id, fill_oid, role, candle_time FROM bot_orders
      WHERE user_id = $1 AND hyperliquid_account_id = $2 AND fill_oid = ANY($3::bigint[])`,
    [userId, accountId, oids]
  );
  return rows.map((row) => ({
    botId: row.bot_instance_id, oid: Number(row.oid), role: row.role, candleTime: row.candle_time == null ? null : Number(row.candle_time),
  }));
}

/** Órdenes enviadas de las que aún no se sabe el `oid`. */
async function listUnresolvedOrders(userId, accountId) {
  const { rows } = await db.query(
    `SELECT bot_instance_id, cloid, role, asset, candle_time, created_at FROM bot_orders
      WHERE user_id = $1 AND hyperliquid_account_id = $2 AND oid IS NULL
      ORDER BY created_at`,
    [userId, accountId]
  );
  return rows.map((row) => ({
    botId: row.bot_instance_id,
    cloid: row.cloid,
    role: row.role,
    asset: row.asset,
    candleTime: row.candle_time == null ? null : Number(row.candle_time),
    createdAt: Number(row.created_at),
  }));
}

/** Inserta los que falten y devuelve los bots que tienen alguno nuevo. */
async function insertFills(userId, fills, now) {
  if (!fills.length) return [];
  const column = (read) => fills.map(read);
  const { rows } = await db.query(
    `INSERT INTO bot_fills (bot_instance_id, user_id, tid, oid, time, asset, side, price, size, fee, closed_pnl,
                            start_position, role, candle_time, created_at)
     SELECT v.bot, $1, v.tid, v.oid, v.time, v.asset, v.side, v.price, v.size, v.fee, v.closed_pnl,
            v.start_position, v.role, v.candle_time, $2
       FROM unnest($3::int[], $4::bigint[], $5::bigint[], $6::bigint[], $7::text[], $8::text[], $9::numeric[],
                   $10::numeric[], $11::numeric[], $12::numeric[], $13::numeric[], $14::text[], $15::bigint[])
         AS v(bot, tid, oid, time, asset, side, price, size, fee, closed_pnl, start_position, role, candle_time)
     ON CONFLICT (bot_instance_id, tid) DO NOTHING
     RETURNING bot_instance_id`,
    [
      userId, now, column((f) => f.botId), column((f) => f.tid), column((f) => f.oid), column((f) => f.time),
      column((f) => f.asset), column((f) => f.side), column((f) => f.price), column((f) => f.size), column((f) => f.fee),
      column((f) => f.closedPnl), column((f) => f.startPosition), column((f) => f.role), column((f) => f.candleTime),
    ]
  );
  return [...new Set(rows.map((row) => row.bot_instance_id))];
}

/** Bots sin archivar de la cuenta con una posición registrada. */
async function listPositionHolders(userId, accountId) {
  const { rows } = await db.query(
    `SELECT id, asset, managed_position_json FROM bot_instances
      WHERE user_id = $1 AND hyperliquid_account_id = $2 AND archived_at IS NULL AND managed_position_json IS NOT NULL`,
    [userId, accountId]
  );
  return rows.map((row) => ({ botId: row.id, asset: row.asset, record: row.managed_position_json }));
}

/** También las que tienen una posición ya cerrada de la que falta alguna salida. */
async function listAccountsWithPositions() {
  const { rows } = await db.query(
    `SELECT user_id, hyperliquid_account_id FROM bot_instances
      WHERE archived_at IS NULL AND managed_position_json IS NOT NULL
     UNION
     SELECT user_id, hyperliquid_account_id FROM bot_orders WHERE role = 'entry' AND NOT settled`
  );
  return rows.map((row) => ({ userId: row.user_id, accountId: row.hyperliquid_account_id }));
}

/**
 * Posiciones de los bots en la cuenta que, según los fills, pueden seguir abiertas:
 * la actual y las que se cerraron sin que conste cómo. Incluye bots archivados.
 * `record`: el registro del bot si es el de esa posición; si no, null.
 */
async function listOpenPeriods(userId, accountId) {
  const { rows } = await db.query(
    `SELECT o.id, o.bot_instance_id, o.asset, o.cloid,
            CASE WHEN b.managed_position_json->>'entryId' = o.cloid THEN b.managed_position_json END AS record
       FROM bot_orders o JOIN bot_instances b ON b.id = o.bot_instance_id
      WHERE o.user_id = $1 AND o.hyperliquid_account_id = $2 AND o.role = 'entry' AND NOT o.settled
      ORDER BY o.id`,
    [userId, accountId]
  );
  return rows.map((row) => ({ id: Number(row.id), botId: row.bot_instance_id, asset: row.asset, entryId: row.cloid, record: row.record }));
}

async function settlePeriods(userId, orderIds) {
  if (!orderIds.length) return;
  await db.query('UPDATE bot_orders SET settled = true WHERE user_id = $1 AND id = ANY($2::bigint[])', [userId, orderIds]);
}

// Un SL o TP (`o`) del que no consta ningún fill.
const WITHOUT_FILLS = `o.role IN ('stop', 'take_profit') AND o.oid IS NOT NULL AND o.fill_oid IS NULL
  AND NOT EXISTS (SELECT 1 FROM bot_fills own WHERE own.bot_instance_id = o.bot_instance_id AND own.oid = o.oid)`;

/**
 * SL y TP sin fills que pudieron ejecutarse con otro `oid`: después de ponerlos hay
 * algún fill `manual` del bot en ese activo. Los ya preguntados, solo si es de `recentFrom` o después.
 */
async function listDoubtfulProtections(userId, accountId, recentFrom) {
  const { rows } = await db.query(
    `SELECT o.id, o.bot_instance_id, o.asset, o.oid, o.role, o.candle_time FROM bot_orders o
      WHERE o.user_id = $1 AND o.hyperliquid_account_id = $2 AND ${WITHOUT_FILLS} AND o.state IS DISTINCT FROM 'cancelled'
        AND EXISTS (SELECT 1 FROM bot_fills f
                     WHERE f.bot_instance_id = o.bot_instance_id AND upper(f.asset) = upper(o.asset) AND f.role = 'manual'
                       AND f.time >= CASE WHEN o.state IS NULL THEN o.created_at - 60000 ELSE $3::bigint END)
      ORDER BY o.id DESC`,
    [userId, accountId, recentFrom]
  );
  return rows.map((row) => ({
    id: Number(row.id), botId: row.bot_instance_id, asset: row.asset, oid: Number(row.oid), role: row.role,
    candleTime: row.candle_time == null ? null : Number(row.candle_time),
  }));
}

/** Los fills `manual` de un bot en un activo entre dos horas. */
async function listManualFills(userId, botId, asset, from, to) {
  const { rows } = await db.query(
    `SELECT ${FILL_COLUMNS} FROM bot_fills f
      WHERE f.user_id = $1 AND f.bot_instance_id = $2 AND upper(f.asset) = upper($3) AND f.role = 'manual' AND f.time BETWEEN $4 AND $5`,
    [userId, botId, asset, from, to]
  );
  return rows.map(mapFill);
}

/** `state` null: sigue abierta. `checkedAt`: de antes de preguntar. */
async function setOrderState(userId, orderId, state, checkedAt) {
  await db.query('UPDATE bot_orders SET state = $3, checked_at = $4 WHERE user_id = $1 AND id = $2', [userId, orderId, state, checkedAt]);
}

/** Los fills de `fillOid` son de esta orden: los guardados recuperan su papel, y los que lleguen lo tendrán. */
async function linkFills(userId, { id, botId, role, candleTime }, fillOid) {
  await db.query("UPDATE bot_orders SET state = 'executed', fill_oid = $3 WHERE user_id = $1 AND id = $2", [userId, id, fillOid]);
  await db.query(
    `UPDATE bot_fills SET role = $4, candle_time = $5
      WHERE user_id = $1 AND bot_instance_id = $2 AND oid = $3 AND role = 'manual'`,
    [userId, botId, fillOid, role, candleTime]
  );
}

/**
 * Si un SL o TP puesto desde esa entrada se ejecutó, o no se sabe, y no consta con qué
 * fills; o si hay un fill `manual` guardado después de la última vez que se preguntó por él.
 */
async function hasUnmatchedProtection(userId, botId, entryId) {
  const { rows } = await db.query(
    `SELECT 1 FROM bot_orders entry
       JOIN bot_orders o ON o.bot_instance_id = entry.bot_instance_id AND o.asset = entry.asset AND o.created_at >= entry.created_at
      WHERE entry.user_id = $1 AND entry.bot_instance_id = $2 AND entry.cloid = $3
        AND ${WITHOUT_FILLS}
        AND (o.state IN ('executed', 'unknown') OR (o.state IS NULL AND EXISTS (
              SELECT 1 FROM bot_fills f
               WHERE f.bot_instance_id = o.bot_instance_id AND upper(f.asset) = upper(o.asset) AND f.role = 'manual'
                 AND f.time >= o.created_at - 60000 AND f.created_at > COALESCE(o.checked_at, 0))))
      LIMIT 1`,
    [userId, botId, entryId]
  );
  return rows.length > 0;
}

/** El `oid` de la entrada de una posición y sus fills desde ella, o null si la entrada aún no consta. */
async function getPositionFills(userId, botId, entryId) {
  const { rows } = await db.query(
    `WITH entry AS (
       SELECT o.oid, o.asset, min(f.time) AS since
         FROM bot_orders o
         JOIN bot_fills f ON f.bot_instance_id = o.bot_instance_id AND f.oid = o.oid
        WHERE o.user_id = $1 AND o.bot_instance_id = $2 AND o.cloid = $3 AND o.role = 'entry'
        GROUP BY o.oid, o.asset
     )
     SELECT ${FILL_COLUMNS}, entry.oid AS entry_oid
       FROM entry
       JOIN bot_fills f ON f.bot_instance_id = $2 AND f.user_id = $1 AND upper(f.asset) = upper(entry.asset) AND f.time >= entry.since`,
    [userId, botId, entryId]
  );
  if (!rows.length) return null;
  return { entryOid: Number(rows[0].entry_oid), fills: rows.map(mapFill) };
}

async function listByBot(userId, botId) {
  const { rows } = await db.query(
    `SELECT ${FILL_COLUMNS} FROM bot_fills f WHERE f.user_id = $1 AND f.bot_instance_id = $2 ORDER BY f.time, f.id`,
    [userId, botId]
  );
  return rows.map(mapFill);
}

/** Los `limit` fills más recientes de un bot, del más antiguo al más nuevo. */
async function listRecentByBot(userId, botId, limit) {
  const { rows } = await db.query(
    `SELECT * FROM (
       SELECT ${FILL_COLUMNS}, f.id FROM bot_fills f
        WHERE f.user_id = $1 AND f.bot_instance_id = $2 ORDER BY f.time DESC, f.id DESC LIMIT $3
     ) recent ORDER BY recent.time, recent.id`,
    [userId, botId, limit]
  );
  return rows.map(mapFill);
}

/**
 * La versión con la que se envió cada orden, por `oid` (también el `fill_oid` de un SL/TP
 * que se ejecutó con otro): `Map(oid -> { versionId, versionNumber })`. Las órdenes de antes
 * de guardarla no salen.
 */
async function listOrderVersions(userId, botId, oids) {
  if (!oids.length) return new Map();
  const { rows } = await db.query(
    `SELECT o.oid, o.fill_oid, o.strategy_version_id, v.number
       FROM bot_orders o
       LEFT JOIN strategy_versions v ON v.id = o.strategy_version_id
      WHERE o.user_id = $1 AND o.bot_instance_id = $2 AND o.strategy_version_id IS NOT NULL
        AND (o.oid = ANY($3::bigint[]) OR o.fill_oid = ANY($3::bigint[]))`,
    [userId, botId, oids]
  );
  const versions = new Map();
  for (const row of rows) {
    const version = { versionId: Number(row.strategy_version_id), versionNumber: row.number == null ? null : Number(row.number) };
    for (const oid of [row.oid, row.fill_oid]) if (oid != null) versions.set(Number(oid), version);
  }
  return versions;
}

/** Desde cuándo hay que repasar la cuenta: null si ningún bot ha enviado órdenes en ella. */
async function getSyncStart(userId, accountId) {
  const { rows } = await db.query(
    `SELECT min(COALESCE(s.synced_until, o.first_order)) AS since
       FROM (SELECT bot_instance_id, min(created_at) AS first_order FROM bot_orders
              WHERE user_id = $1 AND hyperliquid_account_id = $2 GROUP BY bot_instance_id) o
       LEFT JOIN bot_fill_syncs s ON s.bot_instance_id = o.bot_instance_id AND s.hyperliquid_account_id = $2`,
    [userId, accountId]
  );
  return rows[0]?.since == null ? null : Number(rows[0].since);
}

async function setSyncedUntil(userId, accountId, time) {
  await db.query(
    `INSERT INTO bot_fill_syncs (bot_instance_id, hyperliquid_account_id, synced_until)
     SELECT DISTINCT bot_instance_id, hyperliquid_account_id, $3::bigint FROM bot_orders
      WHERE user_id = $1 AND hyperliquid_account_id = $2
     ON CONFLICT (bot_instance_id, hyperliquid_account_id) DO UPDATE SET synced_until = EXCLUDED.synced_until`,
    [userId, accountId, time]
  );
}

module.exports = {
  getPositionFills,
  getSyncStart,
  hasUnmatchedProtection,
  insertFills,
  isExclusiveBotWallet,
  linkFills,
  listAccountsWithPositions,
  listByBot,
  listOrderVersions,
  listRecentByBot,
  listDoubtfulProtections,
  listManualFills,
  listOpenPeriods,
  listOrdersByOid,
  listPositionHolders,
  listUnresolvedOrders,
  removeUnsentOrder,
  saveOrder,
  setOrderState,
  setSyncedUntil,
  settlePeriods,
};

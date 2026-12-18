const db = require('../db');

/** Bloques de tasas de funding ya cerrados (migración 060). Son datos de mercado, sin dueño. */

/** Los guardados entre dos inicios de bloque, inclusive: Map de inicio a { rates, fetchedAt }. */
async function getBlocks(asset, from, to) {
  const { rows } = await db.query(
    'SELECT from_ms, rates, fetched_at FROM funding_rates WHERE asset = $1 AND from_ms BETWEEN $2 AND $3',
    [asset, from, to]
  );
  return new Map(rows.map((row) => [Number(row.from_ms), { rates: row.rates, fetchedAt: Number(row.fetched_at) }]));
}

async function saveBlock({ asset, from, rates, now = Date.now() }) {
  await db.query(
    `INSERT INTO funding_rates (asset, from_ms, rates, fetched_at) VALUES ($1, $2, $3::jsonb, $4)
     ON CONFLICT (asset, from_ms) DO UPDATE SET rates = EXCLUDED.rates, fetched_at = EXCLUDED.fetched_at`,
    [asset, from, JSON.stringify(rates), now]
  );
}

module.exports = { getBlocks, saveBlock };

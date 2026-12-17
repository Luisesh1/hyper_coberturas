const { promisify } = require('util');
const zlib = require('zlib');
const db = require('../db');

/**
 * Velas de los experimentos, guardadas una vez por huella. Son datos de mercado
 * y no tienen dueño: quien las sirva a un usuario ha de llegar a ellas desde una
 * ejecución suya. La huella la calcula quien llama y debe cubrir también activo,
 * temporalidad y fuente.
 */

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const COLUMNS = 'id, fingerprint, asset, timeframe, datasource, from_ms, to_ms, candle_count, created_at';

function mapSummary(row) {
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    asset: row.asset,
    timeframe: row.timeframe,
    datasource: row.datasource,
    from: Number(row.from_ms),
    to: Number(row.to_ms),
    candleCount: row.candle_count,
    createdAt: Number(row.created_at),
  };
}

/** `candles` es null si se podaron. */
async function mapRow(row) {
  if (!row) return null;
  const candles = row.candles_gz ? JSON.parse(await gunzip(row.candles_gz)) : null;
  return { ...mapSummary(row), candles };
}

/**
 * Guarda las velas o, si la huella ya existe, devuelve su fila: la marca como
 * usada y repone las velas si se habían podado. Devuelve la fila sin las velas.
 */
async function save({ fingerprint, asset, timeframe, datasource, from, to, candles, now = Date.now() }) {
  const { rows } = await db.query(
    `INSERT INTO candle_sets (
       fingerprint, asset, timeframe, datasource, from_ms, to_ms, candle_count, candles_gz, created_at, last_used_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
     ON CONFLICT (fingerprint) DO UPDATE
       SET last_used_at = GREATEST(candle_sets.last_used_at, EXCLUDED.last_used_at),
           candles_gz = COALESCE(candle_sets.candles_gz, EXCLUDED.candles_gz)
     WHERE (candle_sets.asset, candle_sets.timeframe, candle_sets.datasource)
         = (EXCLUDED.asset, EXCLUDED.timeframe, EXCLUDED.datasource)
     RETURNING ${COLUMNS}`,
    [fingerprint, asset, timeframe, datasource, from, to, candles.length, await gzip(JSON.stringify(candles)), now]
  );
  if (!rows[0]) throw new Error('La huella ya es de velas de otro activo, temporalidad o fuente');
  return mapSummary(rows[0]);
}

async function getByFingerprint(fingerprint) {
  const { rows } = await db.query(`SELECT ${COLUMNS}, candles_gz FROM candle_sets WHERE fingerprint = $1`, [fingerprint]);
  return mapRow(rows[0]);
}

async function getById(id) {
  const { rows } = await db.query(`SELECT ${COLUMNS}, candles_gz FROM candle_sets WHERE id = $1`, [id]);
  return mapRow(rows[0]);
}

module.exports = { getByFingerprint, getById, save };

const { promisify } = require('util');
const zlib = require('zlib');
const db = require('../db');
const { isEvidence } = require('./experiments.repository');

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

/**
 * Vacía las velas de hasta `limit` conjuntos sin usar desde `before`; la huella se
 * queda. Conserva las que comparten activo, temporalidad y periodo con una ejecución
 * sin terminar, y las de una que es evidencia de un bot sin archivar. Devuelve
 * cuántos ha vaciado.
 */
async function pruneCandles({ before, limit }) {
  const { rowCount } = await db.query(
    `WITH old AS (
       SELECT c.id FROM candle_sets c
        WHERE c.candles_gz IS NOT NULL AND c.last_used_at < $1
          AND NOT EXISTS (
            SELECT 1 FROM experiment_runs r JOIN experiments e ON e.id = r.experiment_id
             WHERE r.status IN ('pending', 'running')
               AND (r.candle_set_id = c.id OR (
                 e.config_json ->> 'asset' = c.asset AND e.config_json ->> 'timeframe' = c.timeframe
                 AND r.from_ms <= c.to_ms AND r.to_ms >= c.from_ms)))
          AND NOT EXISTS (
            SELECT 1 FROM experiment_runs r JOIN experiments e ON e.id = r.experiment_id
             WHERE (r.candle_set_id = c.id
                 OR r.metrics_json #> '{inputs,extra}' @> jsonb_build_array(jsonb_build_object('candleSetId', c.id)))
               AND ${isEvidence('e')})
        ORDER BY c.id LIMIT $2
        FOR UPDATE OF c SKIP LOCKED
     )
     UPDATE candle_sets c SET candles_gz = NULL FROM old WHERE c.id = old.id`,
    [before, limit]
  );
  return rowCount;
}

module.exports = { getByFingerprint, getById, pruneCandles, save };

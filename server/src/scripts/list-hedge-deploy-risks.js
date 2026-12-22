/**
 * Lista de solo lectura para la checklist del despliegue de fix/hedge-audit.
 * Solo consulta Postgres: no llama a Hyperliquid ni a ninguna cadena, no
 * escribe nada e imprime solo ids, activos, modos y estados (nunca claves,
 * direcciones ni importes de cuentas).
 *
 * Que lista (una linea `seccion id=... clave=valor` por fila):
 *  - legacy_orientation: protecciones estaticas/dinamicas activas cuyos
 *    disparos se guardaron en el orden del pool con el estable como token0, o
 *    sin un par estable/volatil. Tras el despliegue la dinamica se pausa
 *    (price_orientation_unknown) y la estatica sigue con sus disparos al precio
 *    viejo: hay que revisarlas en Hyperliquid, desactivarlas y crearlas de nuevo.
 *  - inactive_with_armed_hedges: protecciones ya inactivas con coberturas aun en
 *    un estado vivo (stops de entrada o posicion que nadie gestiona). Cancelar
 *    cada una y cerrar a mano lo que haya abierto.
 *  - dn_inactive_with_short_hint: delta-neutral inactivas que pueden haber
 *    dejado un short (estado a medio desactivar o ultima cantidad > 0). Mirar
 *    la posicion en Hyperliquid y usar force-close-hedge si sigue abierta.
 *  - dn_deactivation_pending: delta-neutral activas a medio desactivar, con la
 *    peticion guardada o con el LP ya cerrado. Las termina la siguiente
 *    evaluacion; vigilarlas tras el reinicio.
 *  - testnet_active: protecciones activas sobre un LP de testnet.
 *
 * Se puede ejecutar antes del despliegue en el contenedor en marcha (la imagen
 * vieja no lleva este archivo; entra por stdin y usa el codigo de clasificacion
 * de la imagen):
 *
 *   docker compose -f docker-compose.prod.yml exec -T server node - < server/src/scripts/list-hedge-deploy-risks.js
 *
 * o, ya desplegado: `node src/scripts/list-hedge-deploy-risks.js`.
 *
 * Con HEDGE_RISKS_SUMMARY=true imprime SOLO cuentas por categoria
 * (`hedge_deploy_risks_dynamic_token0_stable=2`, ...): es lo que el despliegue
 * deja en el log de Actions, que es publico (scripts/deploy/hedge-deploy-risks.sh).
 * La lista con ids solo se saca a mano en el servidor.
 * Salida: `hedge_deploy_risks_total=N` al final. Codigo 0 si ha podido listar
 * (haya o no filas), 2 si no.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const LIVE_HEDGE_STATUSES = [
  'waiting', 'entry_pending', 'entry_filled_pending_sl', 'open', 'open_protected',
  'closing', 'cancel_pending', 'executing_open', 'executing_close',
];
const CLOSE_ACTIONS = ['close-to-usdc', 'close-keep-assets'];
const TESTNET_NETWORKS = ['base-sepolia'];

// Por fichero: junto a services/. Por stdin (`node -`): desde la raiz del servidor.
function loadOrientation() {
  const candidates = [
    path.join(__dirname, '..', 'services', 'delta-neutral-math.service.js'),
    path.join(process.cwd(), 'src', 'services', 'delta-neutral-math.service.js'),
  ];
  const found = candidates.find((file) => fs.existsSync(file));
  if (!found) throw new Error('No se encuentra delta-neutral-math.service.js');
  return require(found).resolveDeltaNeutralOrientation;
}

async function hasColumn(client, column) {
  const { rows } = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'protected_uniswap_pools' AND column_name = $1
     ) AS found`,
    [column],
  );
  return rows[0].found === true;
}

// Los estados se guardan como texto: uno vacio o roto no debe tumbar la lista.
const safeJson = (sql) => sql.replace(/SAFE_JSON\((\w+)\)/g,
  (_m, col) => `(CASE WHEN ${col} ~ '^\\s*\\{' THEN ${col}::jsonb END)`);

function query(client, sql, params) {
  return client.query(safeJson(sql), params);
}

function line(section, fields) {
  const parts = Object.entries(fields)
    .map(([key, value]) => `${key}=${value == null || value === '' ? '-' : String(value).replace(/\s+/g, '_')}`);
  return `${section} ${parts.join(' ')}`;
}

async function listRisks(client, resolveDeltaNeutralOrientation) {
  const out = [];
  const hasOrientation = await hasColumn(client, 'hedge_price_orientation');
  const hasRequest = await hasColumn(client, 'deactivation_requested_at');

  const legacy = await query(client,
    `SELECT id, user_id, protection_mode, inferred_asset, network, token0_symbol, token1_symbol,
            SAFE_JSON(dynamic_state_json)->>'phase' AS phase,
            SAFE_JSON(dynamic_state_json)->>'recoveryStatus' AS recovery
       FROM protected_uniswap_pools
      WHERE status = 'active'
        AND protection_mode IN ('static', 'dynamic')
        ${hasOrientation ? 'AND hedge_price_orientation IS NULL' : ''}
      ORDER BY id`,
  );
  for (const row of legacy.rows) {
    const orientation = resolveDeltaNeutralOrientation({ token0Symbol: row.token0_symbol, token1Symbol: row.token1_symbol });
    if (orientation.eligible && orientation.volatileTokenIndex === 0) continue;
    out.push(line('legacy_orientation', {
      id: row.id,
      user: row.user_id,
      mode: row.protection_mode,
      asset: row.inferred_asset,
      network: row.network,
      pair: `${row.token0_symbol}/${row.token1_symbol}`,
      reason: orientation.eligible ? 'stable_token0' : 'no_stable_volatile_pair',
      phase: row.phase,
      recovery: row.recovery,
    }));
  }

  const armed = await query(client,
    `SELECT h.id AS hedge_id, h.user_id, h.asset, h.direction, h.status AS hedge_status,
            p.id AS protection_id, p.protection_mode, p.last_onchain_action, p.deactivated_at
       FROM hedges h
       JOIN protected_uniswap_pools p ON p.id = h.protected_pool_id
      WHERE p.status = 'inactive'
        AND h.status = ANY($1::text[])
      ORDER BY p.id, h.id`,
    [LIVE_HEDGE_STATUSES],
  );
  for (const row of armed.rows) {
    out.push(line('inactive_with_armed_hedges', {
      protection: row.protection_id,
      hedge: row.hedge_id,
      user: row.user_id,
      mode: row.protection_mode,
      asset: row.asset,
      direction: row.direction,
      hedge_status: row.hedge_status,
      last_action: row.last_onchain_action,
      deactivated_at: row.deactivated_at,
    }));
  }

  const dnInactive = await query(client,
    `SELECT id, user_id, inferred_asset, last_onchain_action,
            SAFE_JSON(strategy_state_json)->>'status' AS st,
            SAFE_JSON(strategy_state_json)->>'lastActualQty' AS qty
       FROM protected_uniswap_pools
      WHERE protection_mode = 'delta_neutral' AND status = 'inactive'
        AND (SAFE_JSON(strategy_state_json)->>'status' IN ('deactivation_pending', 'deactivating')
             OR COALESCE(NULLIF(SAFE_JSON(strategy_state_json)->>'lastActualQty', '')::numeric, 0) > 0)
      ORDER BY id`,
  );
  for (const row of dnInactive.rows) {
    out.push(line('dn_inactive_with_short_hint', {
      id: row.id,
      user: row.user_id,
      asset: row.inferred_asset,
      state: row.st,
      last_qty: row.qty,
      last_action: row.last_onchain_action,
    }));
  }

  const dnPending = await query(client,
    `SELECT id, user_id, inferred_asset, last_onchain_action,
            SAFE_JSON(strategy_state_json)->>'status' AS st
            ${hasRequest ? ', deactivation_requested_at' : ', NULL AS deactivation_requested_at'}
       FROM protected_uniswap_pools
      WHERE protection_mode = 'delta_neutral' AND status = 'active'
        AND (SAFE_JSON(strategy_state_json)->>'status' IN ('deactivation_pending', 'deactivating')
             OR last_onchain_action = ANY($1::text[])
             ${hasRequest ? 'OR deactivation_requested_at IS NOT NULL' : ''})
      ORDER BY id`,
    [CLOSE_ACTIONS],
  );
  for (const row of dnPending.rows) {
    out.push(line('dn_deactivation_pending', {
      id: row.id,
      user: row.user_id,
      asset: row.inferred_asset,
      state: row.st,
      last_action: row.last_onchain_action,
      requested_at: row.deactivation_requested_at,
    }));
  }

  const testnet = await query(client,
    `SELECT id, user_id, protection_mode, inferred_asset, network
       FROM protected_uniswap_pools
      WHERE status = 'active' AND network = ANY($1::text[])
      ORDER BY id`,
    [TESTNET_NETWORKS],
  );
  for (const row of testnet.rows) {
    out.push(line('testnet_active', {
      id: row.id, user: row.user_id, mode: row.protection_mode, asset: row.inferred_asset, network: row.network,
    }));
  }
  return out;
}

// Categorias del resumen, siempre todas (tambien a 0).
const SUMMARY_CATEGORIES = [
  'dynamic_token0_stable', 'static_token0_stable', 'dynamic_no_stable_pair', 'static_no_stable_pair',
  'inactive_with_armed_hedges', 'dn_inactive_with_short_hint', 'dn_deactivation_pending', 'testnet_active',
];

/** Solo cuentas por categoria: para logs que no pueden llevar detalle (Actions es publico). */
function summarize(lines) {
  const counts = Object.fromEntries(SUMMARY_CATEGORIES.map((key) => [key, 0]));
  for (const l of lines) {
    const section = l.split(' ')[0];
    let key = section;
    if (section === 'legacy_orientation') {
      const mode = (l.match(/ mode=(\w+)/) || [])[1];
      const reason = (l.match(/ reason=(\w+)/) || [])[1];
      key = `${mode}_${reason === 'stable_token0' ? 'token0_stable' : 'no_stable_pair'}`;
    }
    if (key in counts) counts[key] += 1;
  }
  return counts;
}

async function main({ log = console.log, summary = process.env.HEDGE_RISKS_SUMMARY === 'true' } = {}) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10_000 });
  let client;
  try {
    const resolveDeltaNeutralOrientation = loadOrientation();
    client = await pool.connect();
    // Solo lectura tambien para Postgres: cualquier escritura fallaria.
    await client.query('BEGIN READ ONLY');
    // Una consulta que espera (p. ej. a un candado de una migracion) no se
    // queda colgada: se corta y el informe sale como no disponible.
    await client.query("SET LOCAL statement_timeout = '15s'");
    const lines = await listRisks(client, resolveDeltaNeutralOrientation);
    await client.query('COMMIT');
    if (summary) {
      for (const [key, count] of Object.entries(summarize(lines))) log(`hedge_deploy_risks_${key}=${count}`);
    } else {
      lines.forEach((l) => log(l));
    }
    log(`hedge_deploy_risks_total=${lines.length}`);
    return 0;
  } catch (err) {
    // En resumen, ni el texto del error: puede llevar nombres de la base.
    log(summary ? 'hedge_deploy_risks=unavailable' : `hedge_deploy_risks_error=${String(err.message).replace(/\s+/g, '_').slice(0, 200)}`);
    return 2;
  } finally {
    client?.release();
    await pool.end().catch(() => {});
  }
}

// Con `node -` (stdin) no hay require.main.
if (require.main === module || module.id === '[stdin]') {
  main().then((code) => process.exit(code));
}

module.exports = { listRisks, main, summarize, SUMMARY_CATEGORIES };

/**
 * Puerta previa al despliegue: comprueba que ningun pg_dump ni transaccion
 * larga mantiene candados sobre la base ANTES de tocar el servidor en marcha.
 *
 * La migracion corre con lock_timeout de 10 s. Si falla porque el volcado
 * nocturno tiene la base, el servidor viejo ya esta parado y el nuevo se
 * reinicia en bucle sin coberturas vigiladas. Mejor no empezar.
 *
 * Antes, y solo mientras no exista la tabla wallet_purposes (migracion 053, que
 * asigna un uso a cada wallet y puede pausar bots), aborta si hay algun bot: un
 * administrador debe revisarlos primero. Con la tabla creada ya no se mira mas.
 * Imprime predeploy_bots_check=pass o =skipped; predeploy_db_check=pass solo sale
 * si todo ha pasado.
 *
 * Se ejecuta DENTRO del contenedor del servidor en marcha (que ya tiene
 * DATABASE_URL y node_modules), enviando el archivo por stdin desde el repo
 * recien descargado, porque la imagen en marcha aun no lo lleva:
 *
 *   docker compose -f docker-compose.prod.yml exec -T server node - < server/src/scripts/predeploy-db-check.js
 *
 * Codigos de salida: 0 libre; 10 ocupada tras esperar; 11 hay bots y falta
 * revisarlos; 2 no se pudo comprobar
 * (cualquier fallo de la consulta tambien aborta el despliegue). El 1 no se usa
 * a proposito: `docker compose exec` lo devuelve cuando el servicio no esta en
 * marcha y no debe confundirse con "ocupada". No imprime
 * credenciales ni texto de consultas.
 *
 * Entorno opcional:
 *   PREDEPLOY_MAX_TX_SECONDS (30)  edad desde la que una transaccion cuenta como larga
 *   PREDEPLOY_WAIT_SECONDS   (180) espera maxima a que se libere
 *   PREDEPLOY_POLL_SECONDS   (5)   pausa entre comprobaciones
 *   PREDEPLOY_QUERY_TIMEOUT_MS (10000) limite de cada consulta (una que no responde falla con 2)
 *   PREDEPLOY_ONLY_BOTS (false) con 'true' solo comprueba los bots (skip_db_gate del despliegue)
 *
 * Sesiones de la propia maquina: una transaccion ociosa ('idle in transaction')
 * que viene de la misma direccion que esta comprobacion (el contenedor del
 * servidor viejo) acaba al reemplazarlo, y bloquear por ella impediria el
 * despliegue que arregla el problema; no cuenta. Una consulta EN CURSO de esa
 * misma direccion si cuenta: sobrevive a parar el contenedor (se vio una de 45 s
 * que mantuvo candados hasta agotar el lock_timeout de la migracion). Un pg_dump
 * cuenta venga de donde venga. Si esta conexion usa socket unix (client_addr
 * NULL), las demas sesiones por socket se consideran propias (IS NOT DISTINCT
 * FROM trata NULL = NULL como igual); aqui la conexion es TCP.
 *
 * Umbral de 30 s: las transacciones de la aplicacion duran milisegundos; una
 * de mas de 30 s ya triplica el lock_timeout de la migracion (10 s) y no
 * suele ser el trabajo normal, mientras que no salta por rafagas de carga. Un
 * pg_dump se detecta ademas por su application_name, sin esperar a su edad.
 * Se ignoran la propia sesion y los autovacuum (backend_type distinto de
 * 'client backend').
 */
const { Pool } = require('pg');

const BLOCKERS_SQL = `
  SELECT pid,
         application_name,
         state,
         COALESCE(EXTRACT(EPOCH FROM (now() - xact_start)), 0)::int AS xact_age_s
    FROM pg_stat_activity
   WHERE datname = current_database()
     AND pid <> pg_backend_pid()
     AND backend_type = 'client backend'
     AND (application_name ILIKE 'pg\\_dump%'
          OR (xact_start IS NOT NULL
              AND now() - xact_start > make_interval(secs => $1)
              AND NOT (client_addr IS NOT DISTINCT FROM inet_client_addr()
                       AND state LIKE 'idle in transaction%')))
   ORDER BY xact_start NULLS LAST`;

/** 'pass' sin bots, 'blocked' con alguno (activo o no), 'skipped' si la 053 ya se aplico. */
async function checkBots(client) {
  const purposes = await client.query("SELECT to_regclass('public.wallet_purposes') IS NOT NULL AS done");
  if (purposes.rows[0].done) return 'skipped';
  const bots = await client.query('SELECT EXISTS (SELECT 1 FROM public.bot_instances) AS found');
  return bots.rows[0].found ? 'blocked' : 'pass';
}

async function findBlockers(client, maxTxSeconds) {
  const { rows } = await client.query(BLOCKERS_SQL, [maxTxSeconds]);
  return rows.map((r) => ({
    pid: r.pid,
    application: r.application_name || '(sin nombre)',
    state: r.state,
    ageSeconds: r.xact_age_s,
    isDump: /^pg_dump/i.test(r.application_name || ''),
  }));
}

function describe(blockers) {
  return blockers.map((b) => `pid ${b.pid} ${b.isDump ? 'pg_dump' : b.application} (${b.state}, transaccion de ${b.ageSeconds} s)`).join('; ');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntilFree(client, { maxTxSeconds, waitSeconds, pollSeconds, log = console.log }) {
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    const blockers = await findBlockers(client, maxTxSeconds);
    if (blockers.length === 0) return { free: true, blockers };
    if (Date.now() >= deadline) return { free: false, blockers };
    log(`Base ocupada (${describe(blockers)}). Espero ${pollSeconds} s.`);
    await sleep(pollSeconds * 1000);
  }
}

const num = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10_000,
    query_timeout: num('PREDEPLOY_QUERY_TIMEOUT_MS', 10_000) });
  pool.on('error', () => {});
  try {
    const bots = await checkBots(pool);
    if (bots === 'blocked') {
      console.error('::error::Despliegue abortado: hay bots y esta version asigna un uso a cada wallet. '
        + 'Un administrador debe revisarlos antes. El servidor anterior no se ha tocado y sigue en marcha.');
      return 11;
    }
    console.log(`predeploy_bots_check=${bots}`);
    if (process.env.PREDEPLOY_ONLY_BOTS === 'true') return 0;
    const result = await waitUntilFree(pool, {
      maxTxSeconds: num('PREDEPLOY_MAX_TX_SECONDS', 30),
      waitSeconds: num('PREDEPLOY_WAIT_SECONDS', 180),
      pollSeconds: Math.max(0.05, num('PREDEPLOY_POLL_SECONDS', 5)),
    });
    if (!result.free) {
      console.error(`::error::Despliegue abortado: la base sigue ocupada (${describe(result.blockers)}). `
        + 'Probablemente es el volcado (pg_dump) o una transaccion larga; la migracion fallaria por lock_timeout. '
        + 'El servidor anterior no se ha tocado y sigue en marcha. Vuelve a lanzar el despliegue cuando termine.');
      return 10;
    }
    console.log('predeploy_db_check=pass');
    return 0;
  } catch (err) {
    console.error(`::error::Despliegue abortado: no se pudo comprobar la base (${err.code || err.message}): no responde o la consulta fallo. El servidor anterior no se ha tocado y sigue en marcha.`);
    return 2;
  } finally {
    // Con una consulta colgada pool.end() podria no volver: no esperar mas de 2 s.
    await Promise.race([pool.end().catch(() => {}), sleep(2000)]);
  }
}

module.exports = { findBlockers, waitUntilFree, BLOCKERS_SQL };

// Con `node -` (stdin) no hay require.main.
if (require.main === module || !require.main) {
  main().then((code) => process.exit(code));
}
